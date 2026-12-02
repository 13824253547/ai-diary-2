import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as argon2 from 'argon2';
import { createHmac, randomUUID } from 'node:crypto';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApiBodyParser } from '../src/common/api-body-parser';
import { MemoryStoreService, type DiaryContentSnapshotRecord } from '../src/common/memory-store.service';
import { PrismaService } from '../src/common/prisma.service';
import { AnchorReadModelService } from '../src/modules/anchors/anchor-read-model.service';
import { ChatDailyAnchorService } from '../src/modules/anchors/chat-daily-anchor.service';
import { ArkMemoryAnchorProvider, MemoryAnchorProviderError } from '../src/modules/anchors/ark-memory-anchor-provider';
import { ArkGrowthInsightProvider, GrowthInsightProviderError } from '../src/modules/growth/ark-growth-insight-provider';
import { GrowthInsightsService } from '../src/modules/growth/growth-insights.service';
import { signAccountToken } from '../src/modules/auth/account-token';
import { EmailVerificationMailer } from '../src/modules/auth/email-verification-mailer';
import { DiscoveryReportMailer } from '../src/modules/discovery/discovery-report-mailer';
import { moderateDiscovery } from '../src/scripts/discovery-moderation';

describe('Backend foundation (e2e)', () => {
  let app: INestApplication;
  let store: MemoryStoreService;
  let prisma: PrismaService;
  const accountA = 'user-e2e-a';
  const accountB = 'user-e2e-b';
  const accountC = 'user-e2e-c';
  const originalEnv = { ...process.env };
  const originalFetch = global.fetch;
  const originalAuthSecret = process.env.ACCOUNT_AUTH_JWT_SECRET;
  const testAuthSecret = 'e2e-account-auth-secret-with-at-least-32-bytes';
  const sentEmailCodes: Array<{ email: string; code: string; purpose: string }> = [];
  const sentResetPasswords: Array<{ email: string; username: string; password: string }> = [];
  let failResetDelivery = false;
  const sendModerationNotice = jest.fn(async (_recipient: string, _reportId: string) => {});

  function sessionIdFor(userId: string) {
    return userId === accountA ? 'session-e2e-a' : userId === accountB ? 'session-e2e-b' : 'session-e2e-c';
  }

  function accountAuthorization(userId: string) {
    const now = Math.floor(Date.now() / 1000);
    return `Bearer ${signAccountToken({
      sub: userId,
      sid: sessionIdFor(userId),
      iat: now,
      exp: now + 60 * 60,
    })}`;
  }

  function createDiaryContentSnapshot(title: string, photoIds: string[]): DiaryContentSnapshotRecord {
    return {
      type: 'travel',
      subtitle: title,
      helperMessage: '',
      characterId: 'character-blue',
      companionName: '自己',
      coverPhotoId: photoIds[0] ?? '',
      posterPhotoIds: photoIds.slice(0, 2),
      blocks: [{
        id: 'block-1',
        type: 'text',
        title,
        content: title,
        photoIds: photoIds.slice(0, 2),
      }],
      people: [],
    };
  }

  async function waitForGenerationCompletion(server: ReturnType<INestApplication['getHttpServer']>, jobId: string, userId: string) {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const response = await request(server)
        .get(`/api/generation/jobs/${jobId}`)
        .set('Authorization', accountAuthorization(userId))
        .expect(200);
      if (response.body.data.status === 'succeeded') {
        return response;
      }
      if (response.body.data.status === 'failed' || response.body.data.status === 'cancelled') {
        throw new Error(`generation job ended unexpectedly with status ${response.body.data.status}`);
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error(`generation job ${jobId} did not complete in time`);
  }

  async function postGenerationJob(
    input: { draftId: string; draftVersion: number; idempotencyKey: string },
    userId: string,
    server: ReturnType<INestApplication['getHttpServer']> = app.getHttpServer(),
    expectedStatus = 201,
  ) {
    const draft = await store.getDraft(input.draftId, userId);
    const selectedPhotoIds = draft?.selectedPhotoIds ?? [];
    let upload = request(server)
      .post('/api/generation/jobs')
      .set('Authorization', accountAuthorization(userId))
      .field('draftId', input.draftId)
      .field('draftVersion', String(input.draftVersion))
      .field('idempotencyKey', input.idempotencyKey)
      .field('photoMetadata', JSON.stringify(selectedPhotoIds.map((photoId, index) => ({
        photoId,
        date: '2026.10.20',
      }))));
    selectedPhotoIds.forEach((photoId, index) => {
      upload = upload.attach('photos', Buffer.from([0xff, 0xd8, 0xff, index, 0xff, 0xd9]), {
        filename: `${photoId}.jpg`,
        contentType: 'image/jpeg',
      });
    });
    return upload.expect(expectedStatus);
  }

  beforeAll(async () => {
    process.env.ACCOUNT_AUTH_JWT_SECRET = testAuthSecret;
    delete process.env.MODERATION_NOTIFY_EMAIL;
    const emailMailer = {
      sendCode: jest.fn(async (email: string, code: string, purpose: string) => {
        sentEmailCodes.push({ email, code, purpose });
      }),
      sendResetPassword: jest.fn(async (email: string, username: string, password: string) => {
        if (failResetDelivery) throw new Error('test delivery failure');
        sentResetPasswords.push({ email, username, password });
      }),
      sendModerationNotice,
    };
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).overrideProvider(EmailVerificationMailer).useValue(emailMailer).compile();

    app = moduleRef.createNestApplication({ bodyParser: false });
    configureApiBodyParser(app);
    store = moduleRef.get(MemoryStoreService);
    prisma = moduleRef.get(PrismaService);
    for (const [id, username] of [[accountA, 'e2e_user_a'], [accountB, 'e2e_user_b'], [accountC, 'e2e_user_c']] as const) {
      await prisma.userAccount.upsert({
        where: { id },
        create: {
          id,
          username,
          email: `${id}@example.test`,
          emailVerifiedAt: new Date(),
          passwordHash: 'test-only-hash',
        },
        update: { email: `${id}@example.test`, emailVerifiedAt: new Date() },
      });
      await prisma.accountSession.upsert({
        where: { userId: id },
        create: {
          id: sessionIdFor(id),
          userId: id,
          expiresAt: new Date(Date.now() + 60 * 60 * 1000),
        },
        update: {
          id: sessionIdFor(id),
          expiresAt: new Date(Date.now() + 60 * 60 * 1000),
          revokedAt: null,
        },
      });
    }
    app.setGlobalPrefix('api');
    await app.init();
  });

  beforeEach(async () => {
    process.env = { ...originalEnv };
    process.env.ACCOUNT_AUTH_JWT_SECRET = testAuthSecret;
    global.fetch = originalFetch;
    sentEmailCodes.length = 0;
    sentResetPasswords.length = 0;
    failResetDelivery = false;
    await store.reset();
    await prisma.authRateLimit.deleteMany();
  });

  afterAll(async () => {
    process.env = { ...originalEnv };
    if (originalAuthSecret === undefined) delete process.env.ACCOUNT_AUTH_JWT_SECRET;
    else process.env.ACCOUNT_AUTH_JWT_SECRET = originalAuthSecret;
    global.fetch = originalFetch;
    await app.close();
  });

  it('GET /api/health', async () => {
    await request(app.getHttpServer())
      .get('/api/health')
      .expect(200)
      .expect(({ body }) => {
        expect(body.ok).toBe(true);
      });
  });

  it('enforces rolling email cooldowns atomically for concurrent requests', async () => {
    if (!app.getHttpServer().listening) await app.listen(0, '127.0.0.1');
    const email = `cooldown_${randomUUID()}@example.test`;
    const captcha = async () => {
      const response = await request(app.getHttpServer()).post('/api/auth/captcha')
        .send({ purpose: 'register' }).expect(201);
      const challengeId = response.body.data.challengeId as string;
      const challenge = await prisma.captchaChallenge.findUniqueOrThrow({ where: { id: challengeId } });
      return { challengeId, x: challenge.targetX };
    };
    const proofs = await Promise.all([captcha(), captcha()]);
    const responses = await Promise.all(proofs.map(proof => request(app.getHttpServer())
      .post('/api/auth/register/email-code').send({ email, captcha: proof })));
    expect(responses.map(response => response.status).sort()).toEqual([201, 429]);
    const blocked = responses.find(response => response.status === 429)!;
    expect(blocked.body.error.code).toBe('email_code_cooldown');
    expect(blocked.body.error.retryAfterSeconds).toBeGreaterThan(0);
    expect(blocked.body.error.retryAfterSeconds).toBeLessThanOrEqual(60);
    expect(sentEmailCodes.filter(item => item.email === email)).toHaveLength(1);

    const cooldownId = createHmac('sha256', testAuthSecret)
      .update(`email-code-cooldown-v2:register:${email}`).digest('hex');
    const expired = new Date(Date.now() - 61_000);
    await prisma.emailVerificationChallenge.update({
      where: { email_purpose: { email, purpose: 'register' } }, data: { createdAt: expired },
    });
    await prisma.authRateLimit.update({ where: { id: cooldownId }, data: { expiresAt: expired } });
    await request(app.getHttpServer()).post('/api/auth/register/email-code')
      .send({ email, captcha: await captcha() }).expect(201);
    expect(sentEmailCodes.filter(item => item.email === email)).toHaveLength(2);
  });

  it('changes a password with email verification and preserves the current session', async () => {
    const id = randomUUID();
    const sessionId = randomUUID();
    const username = `change_${id.replace(/-/g, '').slice(0, 20)}`;
    const email = `${username}@example.test`;
    const oldPassword = 'old-test-password';
    const newPassword = 'new-test-password';
    const expiresAt = new Date(Date.now() + 3_600_000);
    await prisma.userAccount.create({
      data: { id, username, email, emailVerifiedAt: new Date(), passwordHash: await argon2.hash(oldPassword) },
    });
    await prisma.accountSession.create({ data: { id: sessionId, userId: id, expiresAt } });
    const resetId = randomUUID();
    await prisma.emailVerificationChallenge.create({
      data: {
        id: resetId, email, purpose: 'reset', ownerUserId: id,
        codeHash: '0'.repeat(64), expiresAt,
      },
    });
    const iat = Math.floor(Date.now() / 1000);
    const token = `Bearer ${signAccountToken({ sub: id, sid: sessionId, iat, exp: iat + 3600 })}`;
    try {
      const challenge = await request(app.getHttpServer()).post('/api/auth/account/password-change-code')
        .set('Authorization', token).send({ currentPassword: oldPassword }).expect(201);
      const input = {
        currentPassword: oldPassword, newPassword, confirmPassword: newPassword,
        emailChallengeId: challenge.body.data.challengeId, emailCode: sentEmailCodes.at(-1)?.code,
      };
      await request(app.getHttpServer()).post('/api/auth/account/password')
        .set('Authorization', token).send({ ...input, confirmPassword: 'wrong-confirmation' }).expect(400);
      await request(app.getHttpServer()).post('/api/auth/account/password')
        .set('Authorization', token).send({ ...input, emailCode: input.emailCode === '000000' ? '000001' : '000000' }).expect(400);
      const before = await prisma.userAccount.findUniqueOrThrow({ where: { id } });
      expect(await argon2.verify(before.passwordHash, oldPassword)).toBe(true);
      await request(app.getHttpServer()).post('/api/auth/account/password')
        .set('Authorization', token).send(input).expect(201);
      const account = await prisma.userAccount.findUniqueOrThrow({ where: { id } });
      expect(await argon2.verify(account.passwordHash, newPassword)).toBe(true);
      expect(await argon2.verify(account.passwordHash, oldPassword)).toBe(false);
      expect((await prisma.emailVerificationChallenge.findUniqueOrThrow({ where: { id: resetId } })).consumedAt).not.toBeNull();
      await request(app.getHttpServer()).get('/api/auth/me').set('Authorization', token).expect(200);
      await request(app.getHttpServer()).post('/api/auth/account/password')
        .set('Authorization', token).send(input).expect(401);
    } finally {
      await prisma.emailVerificationChallenge.deleteMany({ where: { ownerUserId: id } });
      await prisma.userAccount.deleteMany({ where: { id } });
    }
  });

  it('rolls back a failed reset delivery and revokes the old session on success', async () => {
    const id = randomUUID();
    const username = `reset_${id.replace(/-/g, '').slice(0, 20)}`;
    const email = `${username}@example.test`;
    const originalHash = await argon2.hash('original-password-123');
    await prisma.userAccount.create({
      data: { id, username, email, emailVerifiedAt: new Date(), passwordHash: originalHash },
    });
    await prisma.accountSession.create({
      data: { id: randomUUID(), userId: id, expiresAt: new Date(Date.now() + 60_000) },
    });
    try {
      const captchaResponse = await request(app.getHttpServer()).post('/api/auth/captcha').send({ purpose: 'reset' }).expect(201);
      const captchaId = captchaResponse.body.data.challengeId as string;
      const captcha = await prisma.captchaChallenge.findUniqueOrThrow({ where: { id: captchaId } });
      const issued = await request(app.getHttpServer()).post('/api/auth/password-reset/email-code')
        .send({ email, captcha: { challengeId: captchaId, x: captcha.targetX } }).expect(201);
      const challengeId = issued.body.data.challengeId as string;
      const input = { email, emailChallengeId: challengeId, emailCode: sentEmailCodes.at(-1)?.code };
      failResetDelivery = true;
      await request(app.getHttpServer()).post('/api/auth/password-reset').send(input).expect(500);
      expect((await prisma.userAccount.findUniqueOrThrow({ where: { id } })).passwordHash).toBe(originalHash);
      expect((await prisma.emailVerificationChallenge.findUniqueOrThrow({ where: { id: challengeId } })).consumedAt).toBeNull();
      expect(await prisma.accountSession.count({ where: { userId: id } })).toBe(1);
      failResetDelivery = false;
      await request(app.getHttpServer()).post('/api/auth/password-reset').send(input).expect(201);
      const updated = await prisma.userAccount.findUniqueOrThrow({ where: { id } });
      expect(await argon2.verify(updated.passwordHash, sentResetPasswords[0].password)).toBe(true);
      expect(await prisma.accountSession.count({ where: { userId: id } })).toBe(0);
      await request(app.getHttpServer()).post('/api/auth/password-reset').send(input).expect(400);
    } finally {
      await prisma.emailVerificationChallenge.deleteMany({ where: { email, purpose: 'reset' } });
      await prisma.userAccount.deleteMany({ where: { id } });
    }
  });

  it('registers, replaces the prior session on login, logs out and deletes the account', async () => {
    const username = `e2e_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
    const email = `${username}@example.test`;
    const password = 'e2e-account-password-2026';
    const issueCaptcha = async (purpose: 'register' | 'login') => {
      const issued = await request(app.getHttpServer())
        .post('/api/auth/captcha')
        .send({ purpose })
        .expect(201);
      const challengeId = issued.body.data.challengeId as string;
      const challenge = await prisma.captchaChallenge.findUnique({
        where: { id: challengeId },
        select: { targetX: true },
      });
      if (!challenge) throw new Error('captcha challenge was not persisted');
      return { challengeId, x: challenge.targetX };
    };

    const registrationCaptcha = await issueCaptcha('register');
    const emailChallenge = await request(app.getHttpServer())
      .post('/api/auth/register/email-code')
      .send({ email, captcha: registrationCaptcha })
      .expect(201);
    expect(emailChallenge.body.data).not.toHaveProperty('code');
    const registrationCode = sentEmailCodes.at(-1);
    expect(registrationCode).toMatchObject({ email, purpose: 'register' });

    await request(app.getHttpServer())
      .post('/api/auth/register')
      .send({
        username,
        email,
        password,
        emailChallengeId: emailChallenge.body.data.challengeId,
        emailCode: registrationCode?.code === '000000' ? '000001' : '000000',
      })
      .expect(400);

    const registration = await request(app.getHttpServer())
      .post('/api/auth/register')
      .send({
        username,
        email,
        password,
        emailChallengeId: emailChallenge.body.data.challengeId,
        emailCode: registrationCode?.code,
      })
      .expect(201);
    const firstToken = registration.body.data.accessToken as string;
    const userId = registration.body.data.user.id as string;
    expect(registration.body.data.user.username).toBe(username);
    expect(await prisma.userAccount.findUnique({
      where: { id: userId },
      select: { email: true, emailVerifiedAt: true },
    })).toMatchObject({ email, emailVerifiedAt: expect.any(Date) });

    const loginCaptcha = await issueCaptcha('login');
    const login = await request(app.getHttpServer())
      .post('/api/auth/login')
      .send({ username, password, captcha: loginCaptcha })
      .expect(201);
    const secondToken = login.body.data.accessToken as string;
    expect(secondToken).not.toBe(firstToken);
    await request(app.getHttpServer())
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${firstToken}`)
      .expect(401);
    await request(app.getHttpServer())
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${secondToken}`)
      .expect(200);

    await request(app.getHttpServer())
      .post('/api/auth/logout')
      .set('Authorization', `Bearer ${secondToken}`)
      .expect(201);
    await request(app.getHttpServer())
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${secondToken}`)
      .expect(401);

    const deletionCaptcha = await issueCaptcha('login');
    const deletionLogin = await request(app.getHttpServer())
      .post('/api/auth/login')
      .send({ username, password, captcha: deletionCaptcha })
      .expect(201);
    const deletionToken = deletionLogin.body.data.accessToken as string;
    const ownStory = await prisma.discoveryStory.create({
      data: {
        ownerUserId: userId, publicationStatus: 'published', publishedAt: new Date(), title: 'Own story',
        authorDisplayName: 'Author', coverUri: '', location: '', body: 'Public text', date: new Date(),
      },
    });
    const otherStory = await prisma.discoveryStory.create({
      data: {
        ownerUserId: accountB, publicationStatus: 'published', publishedAt: new Date(), title: 'Other story',
        authorDisplayName: 'Author B', coverUri: '', location: '', body: 'Other public text', date: new Date(),
      },
    });
    await prisma.discoveryBlock.createMany({ data: [
      { actorId: userId, targetId: accountB, displayName: 'Author B' },
      { actorId: accountA, targetId: userId, displayName: 'Author' },
    ] });
    await prisma.discoveryReport.createMany({ data: [
      { reporterId: userId, storyId: otherStory.id, reason: 'other' },
      { reporterId: accountB, storyId: ownStory.id, reason: 'spam' },
    ] });
    const diaryId = `auth-diary-${randomUUID()}`;
    const otherDiaryId = `other-diary-${randomUUID()}`;
    await prisma.diary.createMany({
      data: [
        { id: diaryId, ownerUserId: userId, draftId: randomUUID(), title: 'Auth diary', summary: '', date: new Date(), privacy: 'private', photoIds: [], version: 1 },
        { id: otherDiaryId, ownerUserId: accountB, draftId: randomUUID(), title: 'Other diary', summary: '', date: new Date(), privacy: 'private', photoIds: [], version: 1 },
      ],
    });
    const conversationId = `auth-chat-${randomUUID()}`;
    await prisma.chatConversation.create({ data: { id: conversationId, ownerUserId: userId } });
    await prisma.chatMessage.create({
      data: { id: randomUUID(), conversationId, turnSequence: 1, order: 1, requestId: randomUUID(), role: 'user', text: 'test' },
    });
    const deletionChallenge = await request(app.getHttpServer())
      .post('/api/auth/account/deletion-code')
      .set('Authorization', `Bearer ${deletionToken}`)
      .send({ password })
      .expect(201);
    const deletionCode = sentEmailCodes.at(-1);
    expect(deletionCode).toMatchObject({ email, purpose: 'delete' });
    await request(app.getHttpServer())
      .delete('/api/auth/account')
      .set('Authorization', `Bearer ${deletionToken}`)
      .send({
        password,
        emailChallengeId: deletionChallenge.body.data.challengeId,
        emailCode: deletionCode?.code,
      })
      .expect(200);

    expect(await prisma.userAccount.findUnique({ where: { id: userId } })).toBeNull();
    expect(await prisma.discoveryBlock.count({ where: { OR: [{ actorId: userId }, { targetId: userId }] } })).toBe(0);
    expect(await prisma.discoveryReport.count({ where: { OR: [{ reporterId: userId }, { storyId: ownStory.id }] } })).toBe(0);
    expect(await prisma.discoveryStory.findUnique({ where: { id: otherStory.id } })).not.toBeNull();
    expect(await prisma.accountDeletionJob.findUnique({ where: { ownerUserId: userId } })).toBeNull();
    expect(await prisma.diary.findUnique({ where: { id: diaryId } })).toBeNull();
    expect(await prisma.chatConversation.findUnique({ where: { id: conversationId } })).toBeNull();
    expect(await prisma.chatMessage.count({ where: { conversationId } })).toBe(0);
    expect(await prisma.diary.findUnique({ where: { id: otherDiaryId } })).not.toBeNull();
    await request(app.getHttpServer())
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${deletionToken}`)
      .expect(401);
  });

  it('rolls back email code consumption when registration or account deletion fails', async () => {
    const username = `e2e_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
    const email = `${username}@example.test`;
    const password = 'e2e-account-password-2026';
    const captchaResponse = await request(app.getHttpServer())
      .post('/api/auth/captcha')
      .send({ purpose: 'register' })
      .expect(201);
    const captchaId = captchaResponse.body.data.challengeId as string;
    const captcha = await prisma.captchaChallenge.findUniqueOrThrow({ where: { id: captchaId } });
    const emailResponse = await request(app.getHttpServer())
      .post('/api/auth/register/email-code')
      .send({ email, captcha: { challengeId: captchaId, x: captcha.targetX } })
      .expect(201);
    const challengeId = emailResponse.body.data.challengeId as string;
    const code = sentEmailCodes.at(-1)?.code;

    await request(app.getHttpServer())
      .post('/api/auth/register')
      .send({ username: 'e2e_user_a', email, password, emailChallengeId: challengeId, emailCode: code })
      .expect(409);
    expect((await prisma.emailVerificationChallenge.findUniqueOrThrow({
      where: { id: challengeId },
    })).consumedAt).toBeNull();

    const registration = await request(app.getHttpServer())
      .post('/api/auth/register')
      .send({ username, email, password, emailChallengeId: challengeId, emailCode: code })
      .expect(201);
    const userId = registration.body.data.user.id as string;
    const authorization = `Bearer ${registration.body.data.accessToken}`;
    const deletion = await request(app.getHttpServer())
      .post('/api/auth/account/deletion-code')
      .set('Authorization', authorization)
      .send({ password })
      .expect(201);
    const deletionChallengeId = deletion.body.data.challengeId as string;
    const deletionCode = sentEmailCodes.at(-1)?.code;
    await prisma.accountDeletionJob.create({
      data: { id: randomUUID(), ownerUserId: userId, status: 'pending' },
    });

    await request(app.getHttpServer())
      .delete('/api/auth/account')
      .set('Authorization', authorization)
      .send({ password, emailChallengeId: deletionChallengeId, emailCode: deletionCode })
      .expect(500);
    expect((await prisma.emailVerificationChallenge.findUniqueOrThrow({
      where: { id: deletionChallengeId },
    })).consumedAt).toBeNull();
    expect(await prisma.userAccount.findUnique({ where: { id: userId } })).not.toBeNull();

    await prisma.accountDeletionJob.delete({ where: { ownerUserId: userId } });
    await request(app.getHttpServer())
      .delete('/api/auth/account')
      .set('Authorization', authorization)
      .send({ password, emailChallengeId: deletionChallengeId, emailCode: deletionCode })
      .expect(200);
    expect(await prisma.userAccount.findUnique({ where: { id: userId } })).toBeNull();
  });

  it('keeps only one active session when two logins happen concurrently', async () => {
    const username = `e2e_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
    const password = 'e2e-account-password-2026';
    const userId = randomUUID();
    await prisma.userAccount.create({
      data: {
        id: userId,
        username,
        email: `${username}@example.test`,
        emailVerifiedAt: new Date(),
        passwordHash: await argon2.hash(password),
      },
    });
    const proofs: Array<{ challengeId: string; x: number }> = [];
    for (let index = 0; index < 2; index += 1) {
      const response = await request(app.getHttpServer())
        .post('/api/auth/captcha')
        .send({ purpose: 'login' })
        .expect(201);
      const challengeId = response.body.data.challengeId as string;
      const challenge = await prisma.captchaChallenge.findUniqueOrThrow({ where: { id: challengeId } });
      proofs.push({ challengeId, x: challenge.targetX });
    }

    const logins = await Promise.all(proofs.map(captcha =>
      request(app.getHttpServer()).post('/api/auth/login').send({ username, password, captcha }),
    ));
    expect(logins.map(result => result.status)).toEqual([201, 201]);
    expect(await prisma.accountSession.count({ where: { userId, revokedAt: null } })).toBe(1);
    const statuses = await Promise.all(logins.map(result =>
      request(app.getHttpServer())
        .get('/api/auth/me')
        .set('Authorization', `Bearer ${result.body.data.accessToken}`),
    ));
    expect(statuses.map(result => result.status).sort()).toEqual([200, 401]);
  });

  it('keeps health public while requiring account sessions for private APIs', async () => {
    const health = await request(app.getHttpServer())
      .get('/api/health')
      .expect(200);
    expect(health.body.ok).toBe(true);
    const privateResponse = await request(app.getHttpServer())
      .get('/api/growth/state')
      .expect(401);
    expect(privateResponse.body.error.code).toBe('account_session_invalid');
  });

  it('requires an account session and initializes the flower baseline idempotently', async () => {
    const missingSession = await request(app.getHttpServer())
      .get('/api/growth/state')
      .expect(401);
    expect(missingSession.body.error.code).toBe('account_session_invalid');

    await request(app.getHttpServer())
      .post('/api/growth/flowers/initialize')
      .set('Authorization', accountAuthorization(accountA))
      .expect(201)
      .expect(({ body }) => {
        expect(body.data.flowerAnalysis).toMatchObject({
          status: 'succeeded',
          completedBatches: 0,
          totalBatches: 0,
        });
        expect(body.data.report.unlocked).toBe(false);
      });

    await request(app.getHttpServer())
      .post('/api/growth/flowers/initialize')
      .set('Authorization', accountAuthorization(accountA))
      .expect(201);
    expect(await prisma.growthRecognitionRun.count({ where: { ownerUserId: accountA } })).toBe(1);

    await request(app.getHttpServer())
      .get('/api/growth/state')
      .set('Authorization', accountAuthorization(accountB))
      .expect(200)
      .expect(({ body }) => {
        expect(body.data.flowers.every((flower: { status: string }) => flower.status === 'locked')).toBe(true);
        expect(body.data.report.unlocked).toBe(false);
      });
  });

  it('marks in-flight growth requests interrupted on restart without resubmitting them', async () => {
    const run = await prisma.growthRecognitionRun.create({
      data: {
        ownerUserId: accountA,
        runKey: 'restart-inflight-recognition',
        kind: 'baseline',
        sourceVersion: 'restart-source-version',
        sourceDiaryRefs: [],
        nextBatchIndex: 0,
        inFlightBatchIndex: 0,
        batchCount: 1,
        status: 'running',
      },
    });
    const job = await prisma.growthReportJob.create({
      data: {
        ownerUserId: accountA,
        requestId: 'restart-inflight-report',
        sourceVersion: 'restart-report-version',
        sourceDiaryRefs: [],
        nextBatchIndex: 0,
        inFlightBatchIndex: 1,
        batchCount: 1,
        status: 'running',
      },
    });
    const provider = app.get(ArkGrowthInsightProvider);
    const recognize = jest.spyOn(provider, 'recognizeFlowers');
    const summarize = jest.spyOn(provider, 'summarizeReportChunk');
    const synthesize = jest.spyOn(provider, 'synthesizeReport');

    process.env.NODE_ENV = 'development';
    try {
      await app.get(GrowthInsightsService).onModuleInit();
    } finally {
      process.env = { ...originalEnv };
    }

    try {
      const [recoveredRun, recoveredJob] = await Promise.all([
        prisma.growthRecognitionRun.findUnique({ where: { id: run.id } }),
        prisma.growthReportJob.findUnique({ where: { id: job.id } }),
      ]);
      expect(recoveredRun).toMatchObject({
        status: 'failed',
        failureCode: 'interrupted',
        inFlightBatchIndex: null,
      });
      expect(recoveredJob).toMatchObject({
        status: 'failed',
        failureCode: 'interrupted',
        inFlightBatchIndex: null,
      });
      expect(recognize).not.toHaveBeenCalled();
      expect(summarize).not.toHaveBeenCalled();
      expect(synthesize).not.toHaveBeenCalled();
    } finally {
      recognize.mockRestore();
      summarize.mockRestore();
      synthesize.mockRestore();
    }
  });

  it('persists the device-local publication date on creation and preserves it on edits', async () => {
    const photoIds = ['local-date-photo-1', 'local-date-photo-2', 'local-date-photo-3'];
    const initial = await store.saveDiaryWithCommand({
      draftId: 'local-date-draft',
      idempotencyKey: 'local-date-create',
      title: '本地日期日记',
      summary: '连续记录的一天。',
      location: '',
      date: '2026.10.20',
      publishedLocalDate: '2026-10-20',
      privacy: 'private',
      photoIds,
      contentSnapshot: createDiaryContentSnapshot('本地日期日记', photoIds),
      version: 1,
    }, accountA);

    const created = await prisma.diary.findUnique({ where: { id: initial.diaryId } });
    expect(created?.publishedLocalDate).toBe('2026-10-20');

    await store.saveDiaryWithCommand({
      id: initial.diaryId,
      draftId: 'local-date-draft',
      sourceDiaryId: initial.diaryId,
      sourceDiaryVersion: 1,
      idempotencyKey: 'local-date-edit',
      title: '本地日期日记（已编辑）',
      summary: '编辑仍沿用首发日。',
      location: '',
      date: initial.date,
      publishedLocalDate: '2026-10-21',
      privacy: 'private',
      photoIds,
      contentSnapshot: createDiaryContentSnapshot('本地日期日记（已编辑）', photoIds),
      version: 2,
    }, accountA);

    const edited = await prisma.diary.findUnique({ where: { id: initial.diaryId } });
    expect(edited?.version).toBe(2);
    expect(edited?.publishedLocalDate).toBe('2026-10-20');
  });

  it('authorizes report generation only after three persisted milestones', async () => {
    await prisma.diary.create({
      data: {
        id: 'growth-diary-1',
        ownerUserId: accountA,
        draftId: 'growth-draft-1',
        title: '海边散步',
        summary: '和朋友一起看海。',
        location: '',
        date: new Date('2026-10-20T00:00:00.000Z'),
        publishedLocalDate: '2026-10-20',
        privacy: 'private',
        photoIds: ['photo-1', 'photo-2', 'photo-3'],
        contentSnapshot: {
          type: 'travel',
          subtitle: '',
          helperMessage: '',
          characterId: 'character-blue',
          companionName: '自己',
          coverPhotoId: 'photo-1',
          blocks: [{ id: 'block-1', type: 'text', content: '和许久未见的朋友并肩走到海边。' }],
          people: [],
        },
        version: 1,
      },
    });
    for (const flowerKey of ['pathfinder', 'self-awareness', 'healing']) {
      await prisma.growthFlower.create({
        data: {
          ownerUserId: accountA,
          flowerKey,
          summary: '有日记来源支持的短说明。',
          sourceDiaryIds: ['growth-diary-1'],
          sourceDiaryVersions: [{ id: 'growth-diary-1', version: 1 }],
          sourceHash: `hash-${flowerKey}`,
        },
      });
    }

    await request(app.getHttpServer())
      .post('/api/growth/reports/ensure-current')
      .set('Authorization', accountAuthorization(accountB))
      .expect(403)
      .expect(({ body }) => {
        expect(body.error.code).toBe('not_unlocked');
      });
    await prisma.growthInsightReport.create({
      data: {
        ownerUserId: accountB,
        sourceVersion: 'locked-fixture',
        sourceDiaryIds: ['account-a-private-diary'],
        sourceDiaryVersions: [{ id: 'account-a-private-diary', version: 1 }],
        sourceDiaryCount: 1,
        dimensions: [],
      },
    });
    await request(app.getHttpServer())
      .get('/api/growth/reports/current')
      .set('Authorization', accountAuthorization(accountB))
      .expect(200)
      .expect(({ body }) => {
        expect(body.data.report.unlocked).toBe(false);
        expect(body.data.report.current).toBeUndefined();
      });

    await request(app.getHttpServer())
      .post('/api/growth/reports/ensure-current')
      .set('Authorization', accountAuthorization(accountA))
      .expect(403)
      .expect(({ body }) => {
        expect(body.error.code).toBe('not_unlocked');
      });
    expect(await prisma.growthReportJob.count({ where: { ownerUserId: accountA } })).toBe(0);

    for (const milestoneId of ['first-trip', 'streak-30', 'anchors-100']) {
      await prisma.growthMilestone.create({
        data: {
          ownerUserId: accountA,
          milestoneId,
          sourceDiaryIds: milestoneId === 'first-trip' ? ['growth-diary-1'] : [],
        },
      });
    }

    await request(app.getHttpServer())
      .post('/api/growth/reports/ensure-current')
      .set('Authorization', accountAuthorization(accountA))
      .expect(201)
      .expect(({ body }) => {
        expect(body.data.report).toMatchObject({
          unlocked: true,
          status: 'pending',
        });
        expect(body.data.report.current).toBeUndefined();
        expect(body.data.flowers.map((flower: { status: string }) => flower.status))
          .toEqual(['bloomed', 'bloomed', 'bloomed']);
      });

    expect(await prisma.growthReportJob.count({ where: { ownerUserId: accountA } })).toBe(1);
    expect(await prisma.growthReportJob.count({ where: { ownerUserId: accountB } })).toBe(0);
  });

  it('awards milestone flowers once and retains them when live progress later drops', async () => {
    await prisma.diary.createMany({
      data: Array.from({ length: 30 }, (_, index) => {
        const date = new Date(Date.UTC(2026, 0, index + 1));
        const publishedLocalDate = date.toISOString().slice(0, 10);
        return {
          id: `streak-diary-${index + 1}`,
          ownerUserId: accountA,
          draftId: `streak-draft-${index + 1}`,
          title: `连续记录 ${index + 1}`,
          summary: '成长记录测试日记。',
          location: '',
          date,
          publishedLocalDate,
          privacy: 'private',
          photoIds: [],
          contentSnapshot: { blocks: [] },
          version: 1,
        };
      }),
    });

    const growth = app.get(GrowthInsightsService);
    const anchors = app.get(AnchorReadModelService);
    const countFeed = jest.spyOn(anchors, 'countFeed')
      .mockResolvedValueOnce(100)
      .mockResolvedValueOnce(9);
    try {
      const reached = await growth.getState(accountA);
      expect(reached.milestones).toMatchObject({
        streak30: { currentDays: 30, achieved: true },
        anchors100: { count: 100, achieved: true },
      });
      expect(reached.flowers.map(flower => flower.status))
        .toEqual(['locked', 'bloomed', 'bloomed']);
      expect(reached.report.unlocked).toBe(false);

      await prisma.diary.updateMany({
        where: { ownerUserId: accountA, id: { startsWith: 'streak-diary-' } },
        data: { publishedLocalDate: '2026-03-12' },
      });
      const afterProgressDrop = await growth.getState(accountA);
      expect(afterProgressDrop.milestones).toMatchObject({
        streak30: { currentDays: 1, achieved: true },
        anchors100: { count: 9, achieved: true },
      });
      expect(afterProgressDrop.flowers.map(flower => flower.status))
        .toEqual(['locked', 'bloomed', 'bloomed']);
      expect(await prisma.growthMilestone.count({
        where: { ownerUserId: accountA, milestoneId: { in: ['streak-30', 'anchors-100'] } },
      })).toBe(2);
    } finally {
      countFeed.mockRestore();
    }
  });

  it('persists evidence-bound AI flower awards and a three-dimension report', async () => {
    await prisma.diary.create({
      data: {
        id: 'growth-diary-source',
        ownerUserId: accountA,
        draftId: 'growth-draft-source',
        title: '同行海边',
        summary: '和朋友去看海。',
        location: '',
        date: new Date('2026-10-20T00:00:00.000Z'),
        publishedLocalDate: '2026-10-20',
        privacy: 'private',
        photoIds: ['photo-1', 'photo-2', 'photo-3'],
        contentSnapshot: {
          type: 'travel',
          subtitle: '',
          helperMessage: '',
          characterId: 'character-blue',
          companionName: '自己',
          coverPhotoId: 'photo-1',
          blocks: [{ id: 'block-1', type: 'text', content: '和许久未见的朋友并肩走到海边，心里很放松。' }],
          people: [],
        },
        version: 1,
      },
    });
    const provider = app.get(ArkGrowthInsightProvider);
    const recognize = jest.spyOn(provider, 'recognizeFlowers').mockResolvedValue({
      flowers: [
        { flowerId: 'pathfinder', summary: '你愿意和朋友一起走向新的风景。', sourceDiaryIds: ['growth-diary-source'] },
        { flowerId: 'self-awareness', summary: '你能留意自己在陪伴中的感受。', sourceDiaryIds: ['growth-diary-source'] },
        { flowerId: 'healing', summary: '你在熟悉的陪伴里慢慢放松下来。', sourceDiaryIds: ['growth-diary-source'] },
      ],
      tripDiaryIds: ['growth-diary-source'],
    });
    const summarize = jest.spyOn(provider, 'summarizeReportChunk').mockResolvedValue([
      { dimensionId: 'inner-contrast', observation: '你珍惜熟悉的关系，也愿意走向新风景。', sourceDiaryIds: ['growth-diary-source'] },
      { dimensionId: 'cherished-connections', observation: '你记得与老朋友并肩的时刻。', sourceDiaryIds: ['growth-diary-source'] },
      { dimensionId: 'personality-traits', observation: '你会留意陪伴带给自己的安心。', sourceDiaryIds: ['growth-diary-source'] },
    ]);
    const synthesize = jest.spyOn(provider, 'synthesizeReport').mockResolvedValue([
      { id: 'inner-contrast', title: '内在的小矛盾', content: '你珍惜熟悉的关系，也愿意走向新风景。', sourceDiaryIds: ['growth-diary-source'] },
      { id: 'cherished-connections', title: '真正珍视的东西', content: '你记得与老朋友并肩的时刻。', sourceDiaryIds: ['growth-diary-source'] },
      { id: 'personality-traits', title: '正在形成的特质', content: '你会留意陪伴带给自己的安心。', sourceDiaryIds: ['growth-diary-source'] },
    ]);
    const growth = app.get(GrowthInsightsService);

    await growth.initializeFlowers(accountA);
    const run = await prisma.growthRecognitionRun.findUnique({
      where: { ownerUserId_runKey: { ownerUserId: accountA, runKey: 'baseline-v1' } },
    });
    expect(run).toBeTruthy();
    await (growth as unknown as {
      processRecognitionRun: (runId: string, ownerUserId: string) => Promise<void>;
    }).processRecognitionRun(run!.id, accountA);

    const flowerState = await growth.getState(accountA);
    expect(flowerState.flowers.filter(flower => flower.status === 'bloomed')).toHaveLength(1);
    expect(flowerState.flowers.map(flower => flower.status)).toEqual(['bloomed', 'locked', 'locked']);
    expect(flowerState.milestones.firstTrip).toMatchObject({
      achieved: true,
      sourceDiaryIds: ['growth-diary-source'],
    });
    await expect(growth.ensureCurrentReport(accountA)).rejects.toMatchObject({ code: 'not_unlocked' });
    for (const milestoneId of ['streak-30', 'anchors-100']) {
      await prisma.growthMilestone.create({
        data: { ownerUserId: accountA, milestoneId, sourceDiaryIds: [] },
      });
    }
    expect((await growth.getState(accountA)).flowers.map(flower => flower.status))
      .toEqual(['bloomed', 'bloomed', 'bloomed']);
    expect(recognize).toHaveBeenCalledTimes(1);

    await growth.ensureCurrentReport(accountA);
    const reportJob = await prisma.growthReportJob.findFirst({ where: { ownerUserId: accountA } });
    expect(reportJob).toBeTruthy();
    await (growth as unknown as {
      processReportJob: (jobId: string, ownerUserId: string) => Promise<void>;
    }).processReportJob(reportJob!.id, accountA);

    const reportState = await growth.getState(accountA);
    expect(reportState.report.status).toBe('succeeded');
    expect(reportState.report.current?.sourceDiaryIds).toEqual(['growth-diary-source']);
    expect(reportState.report.current?.dimensions).toHaveLength(3);
    expect(summarize).toHaveBeenCalledTimes(1);
    expect(synthesize).toHaveBeenCalledTimes(1);
    expect(await prisma.growthFlower.count({ where: { ownerUserId: accountA } })).toBe(3);

    const lastGoodReportId = reportState.report.current?.reportId;
    await prisma.diary.update({
      where: { id: 'growth-diary-source' },
      data: {
        version: 2,
        summary: '编辑后的新来源版本。',
        contentSnapshot: {
          type: 'travel',
          subtitle: '',
          helperMessage: '',
          characterId: 'character-blue',
          companionName: '自己',
          coverPhotoId: 'photo-1',
          blocks: [{ id: 'block-1', type: 'text', content: '编辑后仍记得和老朋友同行。' }],
          people: [],
        },
      },
    });
    const staleState = await growth.getState(accountA);
    expect(staleState.report).toMatchObject({ status: 'stale', stale: true });
    expect(staleState.report.current?.reportId).toBe(lastGoodReportId);

    const updateState = await growth.ensureCurrentReport(accountA);
    expect(updateState.report).toMatchObject({ status: 'pending', stale: true });
    expect(updateState.report.current?.reportId).toBe(lastGoodReportId);
    const updateJob = await prisma.growthReportJob.findFirst({
      where: { ownerUserId: accountA, status: 'pending' },
      orderBy: { createdAt: 'desc' },
    });
    expect(updateJob).toBeTruthy();
    summarize.mockRejectedValueOnce(new GrowthInsightProviderError('provider_failed'));
    await (growth as unknown as {
      processReportJob: (jobId: string, ownerUserId: string) => Promise<void>;
    }).processReportJob(updateJob!.id, accountA);
    const failedUpdate = await growth.getState(accountA);
    expect(failedUpdate.report).toMatchObject({ status: 'failed', stale: true });
    expect(failedUpdate.report.current?.reportId).toBe(lastGoodReportId);

    const retried = await growth.retryCurrentReport(accountA);
    expect(retried.report.status).toBe('pending');
    await (growth as unknown as {
      processReportJob: (jobId: string, ownerUserId: string) => Promise<void>;
    }).processReportJob(updateJob!.id, accountA);
    const refreshed = await growth.getState(accountA);
    expect(refreshed.report).toMatchObject({ status: 'succeeded', stale: false });
    expect(refreshed.report.current?.reportId).not.toBe(lastGoodReportId);
    expect(await prisma.growthInsightReport.count({ where: { ownerUserId: accountA } })).toBe(1);

    recognize.mockRestore();
    summarize.mockRestore();
    synthesize.mockRestore();
  });

  it('ignores caller-supplied identity headers and scopes data to the verified account token', async () => {
    await request(app.getHttpServer())
      .post('/api/drafts')
      .set('x-user-id', accountA)
      .send({
        type: 'travel',
        characterId: 'character-blue',
        selectedPhotoIds: ['photo-1', 'photo-2', 'photo-3'],
        privacy: 'private',
        version: 1,
      })
      .expect(401)
      .expect(({ body }) => expect(body.error.code).toBe('account_session_invalid'));

    const created = await request(app.getHttpServer())
      .post('/api/drafts')
      .set('Authorization', accountAuthorization(accountA))
      .set('x-user-id', accountB)
      .send({
        type: 'travel',
        characterId: 'character-blue',
        selectedPhotoIds: ['photo-1', 'photo-2', 'photo-3'],
        privacy: 'private',
        version: 1,
      })
      .expect(201);

    const accountBDrafts = await request(app.getHttpServer())
      .get('/api/drafts')
      .set('Authorization', accountAuthorization(accountB))
      .expect(200);
    expect(accountBDrafts.body.data.some((draft: { id: string }) => draft.id === created.body.data.id)).toBe(false);
  });

  it('supports draft create/save/memories flow', async () => {
    const contentSnapshot = {
      type: 'travel',
      subtitle: '海边散步',
      helperMessage: '',
      characterId: 'character-blue',
      companionName: '自己',
      coverPhotoId: 'photo-1',
      posterPhotoIds: ['photo-1', 'photo-2'],
      blocks: [
        { id: 'block-1', type: 'text', title: '沿海慢行', content: '沿着厦门海边散步。', photoIds: ['photo-1'] },
        { id: 'quote-1', type: 'quote', content: '把时间留给海风。', relatedBlockId: 'block-1' },
        { id: 'photo-block-1', type: 'photo', photoId: 'photo-1', caption: '海边的午后', relatedBlockId: 'block-1' },
      ],
      people: [],
    };
    const draft = await request(app.getHttpServer())
      .post('/api/drafts')
      .set('Authorization', accountAuthorization(accountA))
      .send({
        type: 'travel',
        characterId: 'character-blue',
        selectedPhotoIds: ['photo-1', 'photo-2', 'photo-3'],
        privacy: 'private',
        version: 1,
      })
      .expect(201);

    const saved = await request(app.getHttpServer())
      .post('/api/diaries/save')
      .set('Authorization', accountAuthorization(accountA))
      .send({
        draftId: draft.body.data.id,
        idempotencyKey: `${draft.body.data.id}-save-1`,
        title: '测试日记',
        summary: '海边散步',
        location: '厦门海边',
        date: '2026-10-13',
        privacy: 'private',
        photoIds: ['photo-1', 'photo-2', 'photo-3'],
        contentSnapshot,
        version: 1,
      })
      .expect(201);

    await request(app.getHttpServer())
      .get(`/api/diaries/${saved.body.data.diaryId}`)
      .set('Authorization', accountAuthorization(accountA))
      .expect(200)
      .expect(({ body }) => {
        expect(body.data.id).toBe(saved.body.data.diaryId);
        expect(body.data.privacy).toBe('private');
        expect(body.data.publicBlockIds).toBeUndefined();
        expect(body.data.contentSnapshot).toEqual(contentSnapshot);
      });

    await request(app.getHttpServer())
      .get('/api/memories')
      .set('Authorization', accountAuthorization(accountA))
      .expect(200)
      .expect(({ body }) => {
        expect(body.data.total).toBe(1);
        expect(body.data.items[0].id).toBe(saved.body.data.id);
        expect(body.data.items[0].location).toBe('厦门海边');
        expect(body.data.items[0].contentSnapshot.blocks).toEqual(contentSnapshot.blocks);
      });

    await request(app.getHttpServer())
      .get('/api/memories?month=2026-10&day=2026-10-13&keyword=厦门')
      .set('Authorization', accountAuthorization(accountA))
      .expect(200)
      .expect(({ body }) => {
        expect(body.data.total).toBe(1);
        expect(body.data.items[0].title).toBe('测试日记');
      });
  });

  it('marks a scalar-corrupted database snapshot without hiding the diary metadata', async () => {
    const saved = await store.saveDiary({
      draftId: 'draft-corrupt-content-snapshot',
      title: '正文快照损坏',
      summary: '数据库中的正文快照已损坏。',
      location: '厦门',
      date: '2026-10-13',
      privacy: 'private',
      photoIds: ['photo-1', 'photo-2', 'photo-3'],
      contentSnapshot: createDiaryContentSnapshot('有效初始正文', ['photo-1', 'photo-2', 'photo-3']),
      version: 1,
    }, accountA);
    await prisma.diary.update({
      where: { id: saved.id },
      data: { contentSnapshot: 'corrupt-snapshot-scalar' },
    });

    await request(app.getHttpServer())
      .get(`/api/diaries/${saved.id}`)
      .set('Authorization', accountAuthorization(accountA))
      .expect(200)
      .expect(({ body }) => {
        expect(body.data.id).toBe(saved.id);
        expect(body.data.contentSnapshot).toBeUndefined();
        expect(body.data.contentSnapshotStatus).toBe('invalid');
      });

    await request(app.getHttpServer())
      .get('/api/memories')
      .set('Authorization', accountAuthorization(accountA))
      .expect(200)
      .expect(({ body }) => {
        expect(body.data.total).toBe(1);
        expect(body.data.items[0].id).toBe(saved.id);
        expect(body.data.items[0].contentSnapshotStatus).toBe('invalid');
      });
  });

  it('rejects saves that omit a valid content snapshot', async () => {
    const draft = await request(app.getHttpServer())
      .post('/api/drafts')
      .set('Authorization', accountAuthorization(accountA))
      .send({
        type: 'travel',
        characterId: 'character-blue',
        selectedPhotoIds: ['photo-1', 'photo-2', 'photo-3'],
        privacy: 'private',
        version: 1,
      })
      .expect(201);

    await request(app.getHttpServer())
      .post('/api/diaries/save')
      .set('Authorization', accountAuthorization(accountA))
      .send({
        draftId: draft.body.data.id,
        idempotencyKey: 'missing-content-snapshot',
        title: '缺少正文的日记',
        summary: '不应被假保存',
        location: '厦门',
        date: '2026-10-15',
        privacy: 'private',
        photoIds: ['photo-1', 'photo-2', 'photo-3'],
        version: 1,
      })
      .expect(400)
      .expect(({ body }) => {
        expect(body.error.code).toBe('invalid_input');
      });

    await request(app.getHttpServer())
      .post('/api/diaries/save')
      .set('Authorization', accountAuthorization(accountA))
      .send({
        draftId: draft.body.data.id,
        idempotencyKey: 'invalid-content-photo-reference',
        title: '越界照片正文',
        summary: '引用不属于日记的照片',
        location: '厦门',
        date: '2026-10-15',
        privacy: 'private',
        photoIds: ['photo-1', 'photo-2', 'photo-3'],
        contentSnapshot: {
          ...createDiaryContentSnapshot('越界照片正文', ['photo-1', 'photo-2', 'photo-3']),
          blocks: [{
            id: 'block-1',
            type: 'text',
            content: '不应引用未选择的照片。',
            photoIds: ['photo-outside-selection'],
          }],
        },
        version: 1,
      })
      .expect(400)
      .expect(({ body }) => {
        expect(body.error.code).toBe('invalid_input');
      });

    await request(app.getHttpServer())
      .post('/api/diaries/save')
      .set('Authorization', accountAuthorization(accountA))
      .send({
        draftId: draft.body.data.id,
        idempotencyKey: 'duplicate-person-ids',
        title: '人物标识重复',
        summary: '两个候选不能共享一个标识。',
        location: '厦门',
        date: '2026-10-15',
        privacy: 'private',
        photoIds: ['photo-1', 'photo-2', 'photo-3'],
        contentSnapshot: {
          ...createDiaryContentSnapshot('人物标识重复', ['photo-1', 'photo-2', 'photo-3']),
          people: [
            { id: 'person-duplicate', name: '同行者甲', photoIds: ['photo-1'], avatarPhotoId: 'photo-1' },
            { id: 'person-duplicate', name: '同行者乙', photoIds: ['photo-2'], avatarPhotoId: 'photo-2' },
          ],
        },
        version: 1,
      })
      .expect(400)
      .expect(({ body }) => {
        expect(body.error.code).toBe('invalid_input');
      });

    await request(app.getHttpServer())
      .get('/api/memories')
      .set('Authorization', accountAuthorization(accountA))
      .expect(200)
      .expect(({ body }) => {
        expect(body.data.total).toBe(0);
      });
  });

  it('rolls back a diary when its save command write fails and retries atomically', async () => {
    const idempotencyKey = 'transaction-failure-retry';
    const draft = await request(app.getHttpServer())
      .post('/api/drafts')
      .set('Authorization', accountAuthorization(accountA))
      .send({
        type: 'travel',
        characterId: 'character-blue',
        selectedPhotoIds: ['photo-1', 'photo-2', 'photo-3'],
        privacy: 'private',
        version: 1,
      })
      .expect(201);
    const saveInput = {
      draftId: draft.body.data.id,
      idempotencyKey,
      title: '事务回滚后重试',
      summary: '保留可重试草稿',
      location: '厦门',
      date: '2026-10-15',
      privacy: 'private',
      photoIds: ['photo-1', 'photo-2', 'photo-3'],
      contentSnapshot: createDiaryContentSnapshot('事务回滚后重试', ['photo-1', 'photo-2', 'photo-3']),
      version: 1,
    };

    const mutablePrisma = prisma as unknown as {
      $transaction: (...args: any[]) => Promise<unknown>;
    };
    const originalTransaction = mutablePrisma.$transaction;
    let failureInjected = false;
    mutablePrisma.$transaction = (callback: (transaction: any) => Promise<unknown>, options?: unknown) => originalTransaction.call(
      prisma,
      (transaction: any) => callback(new Proxy(transaction, {
        get(target, property, receiver) {
          const delegate = Reflect.get(target, property, receiver);
          if (property !== 'saveCommand' || !delegate) return delegate;
          return new Proxy(delegate, {
            get(delegateTarget, method, delegateReceiver) {
              if (method === 'create') {
                return async () => {
                  failureInjected = true;
                  throw new Error('injected save command write failure');
                };
              }
              const value = Reflect.get(delegateTarget, method, delegateReceiver);
              return typeof value === 'function' ? value.bind(delegateTarget) : value;
            },
          });
        },
      })),
      options,
    );
    try {
      await request(app.getHttpServer())
        .post('/api/diaries/save')
        .set('Authorization', accountAuthorization(accountA))
        .send(saveInput)
        .expect(500);
      expect(failureInjected).toBe(true);

      await request(app.getHttpServer())
        .get('/api/memories')
        .set('Authorization', accountAuthorization(accountA))
        .expect(200)
        .expect(({ body }) => {
          expect(body.data.total).toBe(0);
        });

      await request(app.getHttpServer())
        .get(`/api/diaries/save-results/${idempotencyKey}`)
        .set('Authorization', accountAuthorization(accountA))
        .expect(404);

      await request(app.getHttpServer())
        .get(`/api/drafts/${draft.body.data.id}`)
        .set('Authorization', accountAuthorization(accountA))
        .expect(200)
        .expect(({ body }) => {
          expect(body.data.id).toBe(draft.body.data.id);
          expect(body.data.selectedPhotoIds).toEqual(saveInput.photoIds);
        });
    } finally {
      mutablePrisma.$transaction = originalTransaction;
    }

    const retry = await request(app.getHttpServer())
      .post('/api/diaries/save')
      .set('Authorization', accountAuthorization(accountA))
      .send(saveInput)
      .expect(201);

    await request(app.getHttpServer())
      .get('/api/memories')
      .set('Authorization', accountAuthorization(accountA))
      .expect(200)
      .expect(({ body }) => {
        expect(body.data.total).toBe(1);
        expect(body.data.items[0].id).toBe(retry.body.data.diaryId);
        expect(body.data.items[0].contentSnapshot.blocks).toEqual(saveInput.contentSnapshot.blocks);
      });
  });

  it('supports save result lookup and idempotent retry', async () => {
    const draft = await request(app.getHttpServer())
      .post('/api/drafts')
      .set('Authorization', accountAuthorization(accountA))
      .send({
        type: 'travel',
        characterId: 'character-blue',
        selectedPhotoIds: ['photo-1', 'photo-2', 'photo-3'],
        privacy: 'private',
        version: 1,
      })
      .expect(201);

    const first = await request(app.getHttpServer())
      .post('/api/diaries/save')
      .set('Authorization', accountAuthorization(accountA))
      .send({
        draftId: draft.body.data.id,
        idempotencyKey: `${draft.body.data.id}-save-1`,
        title: '幂等测试日记',
        summary: '第一次保存',
        location: '泉州',
        date: '2026-10-12',
        privacy: 'private',
        photoIds: ['photo-1', 'photo-2', 'photo-3'],
        contentSnapshot: createDiaryContentSnapshot('幂等测试日记', ['photo-1', 'photo-2', 'photo-3']),
        version: 1,
      })
      .expect(201);

    await request(app.getHttpServer())
      .get(`/api/diaries/save-results/${draft.body.data.id}-save-1`)
      .set('Authorization', accountAuthorization(accountA))
      .expect(200)
      .expect(({ body }) => {
        expect(body.data.diaryId).toBe(first.body.data.diaryId);
        expect(body.data.savedVersion).toBe(1);
      });

    await request(app.getHttpServer())
      .post('/api/diaries/save')
      .set('Authorization', accountAuthorization(accountA))
      .send({
        draftId: draft.body.data.id,
        idempotencyKey: `${draft.body.data.id}-save-1`,
        title: '幂等测试日记',
        summary: '第二次保存',
        location: '泉州',
        date: '2026-10-12',
        privacy: 'private',
        photoIds: ['photo-1', 'photo-2', 'photo-3'],
        contentSnapshot: createDiaryContentSnapshot('幂等测试日记', ['photo-1', 'photo-2', 'photo-3']),
        version: 1,
      })
      .expect(201)
      .expect(({ body }) => {
        expect(body.data.diaryId).toBe(first.body.data.diaryId);
      });
  });

  it('rejects a save idempotency key reused for a different draft or source revision', async () => {
    const photos = ['photo-1', 'photo-2', 'photo-3'];
    const newSave = {
      draftId: 'draft-idempotency-new-a',
      idempotencyKey: 'save-idempotency-shared-key',
      title: '首次保存',
      summary: '初始摘要',
      location: '泉州',
      date: '2026-10-12',
      privacy: 'private',
      photoIds: photos,
      contentSnapshot: createDiaryContentSnapshot('首次保存', photos),
      version: 1,
    };
    await request(app.getHttpServer())
      .post('/api/diaries/save')
      .set('Authorization', accountAuthorization(accountA))
      .send(newSave)
      .expect(201);
    await request(app.getHttpServer())
      .post('/api/diaries/save')
      .set('Authorization', accountAuthorization(accountA))
      .send({ ...newSave, draftId: 'draft-idempotency-new-b' })
      .expect(409)
      .expect(({ body }) => {
        expect(body.error.code).toBe('version_conflict');
        expect(body.error.retryable).toBe(false);
      });

    const source = await store.saveDiary({
      draftId: 'draft-idempotency-source',
      title: '待编辑作品',
      summary: '原始摘要',
      location: '杭州',
      date: '2026-10-10',
      privacy: 'private',
      photoIds: photos,
      contentSnapshot: createDiaryContentSnapshot('待编辑作品', photos),
      version: 1,
    }, accountA);
    const editSave = {
      id: source.id,
      draftId: 'draft-idempotency-edit',
      sourceDiaryId: source.id,
      sourceDiaryVersion: 1,
      idempotencyKey: 'save-idempotency-edit-key',
      title: '编辑后作品',
      summary: '更新摘要',
      location: '杭州',
      date: '2026-10-11',
      privacy: 'private',
      photoIds: photos,
      contentSnapshot: createDiaryContentSnapshot('编辑后作品', photos),
      version: 1,
    };
    await request(app.getHttpServer())
      .post('/api/diaries/save')
      .set('Authorization', accountAuthorization(accountA))
      .send(editSave)
      .expect(201);
    await request(app.getHttpServer())
      .post('/api/diaries/save')
      .set('Authorization', accountAuthorization(accountA))
      .send({ ...editSave, sourceDiaryVersion: 2 })
      .expect(409)
      .expect(({ body }) => {
        expect(body.error.code).toBe('version_conflict');
        expect(body.error.retryable).toBe(false);
      });
  });

  it('returns the original save result after the diary has a later edit', async () => {
    const draft = await request(app.getHttpServer())
      .post('/api/drafts')
      .set('Authorization', accountAuthorization(accountA))
      .send({
        type: 'travel',
        characterId: 'character-blue',
        selectedPhotoIds: ['photo-1', 'photo-2', 'photo-3'],
        privacy: 'private',
        version: 1,
      })
      .expect(201);
    const originalSave = {
      draftId: draft.body.data.id,
      idempotencyKey: `${draft.body.data.id}-save-1`,
      title: '首次保存',
      summary: '初始内容',
      location: '泉州',
      date: '2026-10-12',
      privacy: 'private',
      photoIds: ['photo-1', 'photo-2', 'photo-3'],
      contentSnapshot: createDiaryContentSnapshot('首次保存', ['photo-1', 'photo-2', 'photo-3']),
      version: 1,
    };
    const first = await request(app.getHttpServer())
      .post('/api/diaries/save')
      .set('Authorization', accountAuthorization(accountA))
      .send(originalSave)
      .expect(201);

    await request(app.getHttpServer())
      .post('/api/diaries/save')
      .set('Authorization', accountAuthorization(accountA))
      .send({
        id: first.body.data.diaryId,
        draftId: 'later-edit-draft',
        sourceDiaryId: first.body.data.diaryId,
        sourceDiaryVersion: 1,
        idempotencyKey: 'later-edit-save',
        title: '后续编辑',
        summary: '更新后的内容',
        location: '厦门',
        date: '2026-10-13',
        privacy: 'private',
        photoIds: ['photo-1', 'photo-2', 'photo-3'],
        contentSnapshot: createDiaryContentSnapshot('后续编辑', ['photo-1', 'photo-2', 'photo-3']),
        version: 1,
      })
      .expect(201);

    const replay = await request(app.getHttpServer())
      .post('/api/diaries/save')
      .set('Authorization', accountAuthorization(accountA))
      .send(originalSave)
      .expect(201);
    const result = await request(app.getHttpServer())
      .get(`/api/diaries/save-results/${originalSave.idempotencyKey}`)
      .set('Authorization', accountAuthorization(accountA))
      .expect(200);

    expect(replay.body.data).toEqual({
      diaryId: first.body.data.diaryId,
      draftId: originalSave.draftId,
      savedVersion: 1,
      id: first.body.data.diaryId,
    });
    expect(replay.body.data).toEqual(result.body.data);
    await request(app.getHttpServer())
      .get(`/api/diaries/${first.body.data.diaryId}`)
      .set('Authorization', accountAuthorization(accountA))
      .expect(200)
      .expect(({ body }) => {
        expect(body.data.title).toBe('后续编辑');
        expect(body.data.version).toBe(2);
      });
  });

  it('rejects save when source diary version conflicts', async () => {
    const original = await store.saveDiary({
      draftId: 'draft-source-1',
      title: '原始版本',
      summary: '旧内容',
      location: '杭州',
      date: '2026.10.01',
      privacy: 'private',
      photoIds: ['photo-1', 'photo-2', 'photo-3'],
      version: 2,
    }, accountA);

    await request(app.getHttpServer())
      .post('/api/diaries/save')
      .set('Authorization', accountAuthorization(accountA))
      .send({
        id: original.id,
        draftId: 'draft-edit-1',
        sourceDiaryId: original.id,
        sourceDiaryVersion: 1,
        idempotencyKey: 'draft-edit-1-save-2',
        title: '冲突版本',
        summary: '新内容',
        location: '杭州',
        date: '2026-10-13',
        privacy: 'private',
        photoIds: ['photo-1', 'photo-2', 'photo-3'],
        contentSnapshot: createDiaryContentSnapshot('冲突版本', ['photo-1', 'photo-2', 'photo-3']),
        version: 2,
      })
      .expect(409)
      .expect(({ body }) => {
        expect(body.error.code).toBe('version_conflict');
      });
  });

  it('allows only one concurrent edit from the same source diary version', async () => {
    const original = await store.saveDiary({
      draftId: 'draft-concurrent-source',
      title: '并发编辑前',
      summary: '原始摘要',
      location: '杭州',
      date: '2026.10.01',
      privacy: 'private',
      photoIds: ['photo-1', 'photo-2', 'photo-3'],
      version: 1,
    }, accountA);

    const save = (suffix: string) => request(app.getHttpServer())
      .post('/api/diaries/save')
      .set('Authorization', accountAuthorization(accountA))
      .send({
        id: original.id,
        draftId: `draft-concurrent-${suffix}`,
        sourceDiaryId: original.id,
        sourceDiaryVersion: original.version,
        idempotencyKey: `concurrent-save-${suffix}`,
        title: `并发版本 ${suffix}`,
        summary: `摘要 ${suffix}`,
        location: '杭州',
        date: '2026-10-02',
        privacy: 'private',
        photoIds: ['photo-1', 'photo-2', 'photo-3'],
        contentSnapshot: createDiaryContentSnapshot(`并发版本 ${suffix}`, ['photo-1', 'photo-2', 'photo-3']),
        version: 1,
      });

    const responses = await Promise.all([save('a'), save('b')]);
    expect(responses.map(response => response.status).sort()).toEqual([201, 409]);
    expect(responses.find(response => response.status === 409)?.body.error.code).toBe('version_conflict');

    await request(app.getHttpServer())
      .get(`/api/diaries/${original.id}`)
      .set('Authorization', accountAuthorization(accountA))
      .expect(200)
      .expect(({ body }) => {
        expect(body.data.version).toBe(2);
        expect(['并发版本 a', '并发版本 b']).toContain(body.data.title);
      });
  });

  it('returns the same result for concurrent retries of one edit command', async () => {
    const original = await store.saveDiary({
      draftId: 'draft-concurrent-idempotent-source',
      title: '幂等并发编辑前',
      summary: '原始摘要',
      location: '杭州',
      date: '2026.10.01',
      privacy: 'private',
      photoIds: ['photo-1', 'photo-2', 'photo-3'],
      contentSnapshot: createDiaryContentSnapshot('幂等并发编辑后', ['photo-1', 'photo-2', 'photo-3']),
      version: 1,
    }, accountA);
    const body = {
      id: original.id,
      draftId: 'draft-concurrent-idempotent',
      sourceDiaryId: original.id,
      sourceDiaryVersion: original.version,
      idempotencyKey: 'concurrent-idempotent-edit',
      title: '幂等并发编辑后',
      summary: '同一命令重复提交',
      location: '杭州',
      date: '2026-10-02',
      privacy: 'private',
      photoIds: ['photo-1', 'photo-2', 'photo-3'],
        contentSnapshot: createDiaryContentSnapshot('幂等并发编辑后', ['photo-1', 'photo-2', 'photo-3']),
      version: 1,
    };
    const submit = () => request(app.getHttpServer())
      .post('/api/diaries/save')
      .set('Authorization', accountAuthorization(accountA))
      .send(body);

    const responses = await Promise.all([submit(), submit()]);
    expect(responses.map(response => response.status)).toEqual([201, 201]);
    expect(responses[0].body.data.diaryId).toBe(original.id);
    expect(responses[1].body.data.diaryId).toBe(original.id);
    expect(responses[0].body.data.savedVersion).toBe(2);
    expect(responses[1].body.data.savedVersion).toBe(2);

    await request(app.getHttpServer())
      .get(`/api/diaries/${original.id}`)
      .set('Authorization', accountAuthorization(accountA))
      .expect(200)
      .expect(({ body: responseBody }) => {
        expect(responseBody.data.version).toBe(2);
        expect(responseBody.data.title).toBe('幂等并发编辑后');
      });
  });

  it('updates the existing diary in memories after edit save without creating a second record', async () => {
    const original = await store.saveDiary({
      draftId: 'draft-source-2',
      title: '编辑前标题',
      summary: '编辑前摘要',
      location: '苏州',
      date: '2026.10.02',
      privacy: 'private',
      photoIds: ['photo-1', 'photo-2', 'photo-3'],
      version: 1,
    }, accountA);
    const contentSnapshot = {
      type: 'travel',
      subtitle: '修改后的副标题',
      helperMessage: '',
      characterId: 'character-green',
      companionName: '同行人',
      coverPhotoId: 'photo-2',
      posterPhotoIds: ['photo-2', 'photo-3'],
      blocks: [
        { id: 'edited-block-1', type: 'text', title: '新段落', content: '修改后的真实正文。', photoIds: ['photo-2'] },
      ],
      people: [],
    };

    await request(app.getHttpServer())
      .post('/api/diaries/save')
      .set('Authorization', accountAuthorization(accountA))
      .send({
        id: original.id,
        draftId: 'draft-edit-2',
        sourceDiaryId: original.id,
        sourceDiaryVersion: original.version,
        idempotencyKey: 'draft-edit-2-save-1',
        title: '编辑后标题',
        summary: '编辑后摘要',
        location: '苏州平江路',
        date: '2026-10-14',
        privacy: 'private',
        photoIds: ['photo-1', 'photo-2', 'photo-3'],
        contentSnapshot,
        version: original.version,
      })
      .expect(201)
      .expect(({ body }) => {
        expect(body.data.diaryId).toBe(original.id);
        expect(body.data.savedVersion).toBe(2);
      });

    await request(app.getHttpServer())
      .get(`/api/diaries/${original.id}`)
      .set('Authorization', accountAuthorization(accountA))
      .expect(200)
      .expect(({ body }) => {
        expect(body.data.version).toBe(2);
        expect(body.data.contentSnapshot).toEqual(contentSnapshot);
      });

    await request(app.getHttpServer())
      .get('/api/memories?keyword=编辑后标题')
      .set('Authorization', accountAuthorization(accountA))
      .expect(200)
      .expect(({ body }) => {
        expect(body.data.total).toBe(1);
        expect(body.data.items[0].id).toBe(original.id);
        expect(body.data.items[0].title).toBe('编辑后标题');
        expect(body.data.items[0].summary).toBe('编辑后摘要');
        expect(body.data.items[0].location).toBe('苏州平江路');
        expect(body.data.items[0].date).toBe('2026.10.14');
        expect(body.data.items[0].contentSnapshot).toEqual(contentSnapshot);
      });

    await request(app.getHttpServer())
      .get('/api/memories')
      .set('Authorization', accountAuthorization(accountA))
      .expect(200)
      .expect(({ body }) => {
        expect(body.data.total).toBe(1);
        expect(body.data.items[0].id).toBe(original.id);
      });
  });

  it('persists an applied material photo on the existing diary without changing another diary', async () => {
    const source = await store.saveDiary({
      draftId: 'draft-material-source',
      title: '素材追加前',
      summary: '原有段落',
      location: '苏州',
      date: '2026-10-10',
      privacy: 'private',
      photoIds: ['photo-1', 'photo-2', 'photo-3'],
      contentSnapshot: createDiaryContentSnapshot('原有段落', ['photo-1', 'photo-2', 'photo-3']),
      version: 1,
    }, accountA);
    const other = await store.saveDiary({
      draftId: 'draft-material-other',
      title: '另一篇日记',
      summary: '保持原样',
      location: '杭州',
      date: '2026-10-11',
      privacy: 'private',
      photoIds: ['photo-5', 'photo-6', 'photo-7'],
      contentSnapshot: createDiaryContentSnapshot('保持原样', ['photo-5', 'photo-6', 'photo-7']),
      version: 1,
    }, accountA);
    const contentSnapshot: DiaryContentSnapshotRecord = {
      type: 'travel',
      subtitle: '素材追加后的副标题',
      helperMessage: '',
      characterId: 'character-blue',
      companionName: '自己',
      coverPhotoId: 'photo-1',
      posterPhotoIds: ['photo-1', 'photo-2'],
      blocks: [{
        id: 'material-block-1',
        type: 'text',
        title: '同一段落',
        content: '原有正文继续保留。',
        photoIds: ['photo-1', 'photo-4'],
      }],
      people: [],
    };

    await request(app.getHttpServer())
      .post('/api/diaries/save')
      .set('Authorization', accountAuthorization(accountA))
      .send({
        id: source.id,
        draftId: 'draft-material-edit',
        sourceDiaryId: source.id,
        sourceDiaryVersion: source.version,
        idempotencyKey: 'mat002-material-apply-save',
        title: '素材追加后',
        summary: '原有段落',
        location: '苏州',
        date: '2026-10-10',
        privacy: 'private',
        photoIds: ['photo-1', 'photo-2', 'photo-3', 'photo-4'],
        contentSnapshot,
        version: source.version,
      })
      .expect(201)
      .expect(({ body }) => {
        expect(body.data.diaryId).toBe(source.id);
        expect(body.data.savedVersion).toBe(2);
      });

    await request(app.getHttpServer())
      .get(`/api/diaries/${source.id}`)
      .set('Authorization', accountAuthorization(accountA))
      .expect(200)
      .expect(({ body }) => {
        expect(body.data.id).toBe(source.id);
        expect(body.data.version).toBe(2);
        expect(body.data.photoIds).toEqual(['photo-1', 'photo-2', 'photo-3', 'photo-4']);
        expect(body.data.contentSnapshot).toEqual(contentSnapshot);
      });

    await request(app.getHttpServer())
      .get(`/api/diaries/${other.id}`)
      .set('Authorization', accountAuthorization(accountA))
      .expect(200)
      .expect(({ body }) => {
        expect(body.data.id).toBe(other.id);
        expect(body.data.version).toBe(1);
        expect(body.data.photoIds).toEqual(['photo-5', 'photo-6', 'photo-7']);
        expect(body.data.contentSnapshot).toEqual(other.contentSnapshot);
      });

    await request(app.getHttpServer())
      .get('/api/memories')
      .set('Authorization', accountAuthorization(accountA))
      .expect(200)
      .expect(({ body }) => {
        expect(body.data.total).toBe(2);
        expect(body.data.items.filter((item: { id: string }) => item.id === source.id)).toHaveLength(1);
        expect(body.data.items.find((item: { id: string }) => item.id === source.id).photoIds).toContain('photo-4');
      });
  });

  it('persists diary visibility and selected public blocks through the sharing endpoint', async () => {
    const diary = await store.saveDiary({
      draftId: 'draft-share-1',
      title: '公开范围测试',
      summary: '准备公开一段内容',
      location: '台南',
      date: '2026.10.03',
      privacy: 'private',
      photoIds: ['photo-1', 'photo-2', 'photo-3'],
      contentSnapshot: {
        type: 'travel',
        subtitle: '台南慢行',
        helperMessage: '',
        characterId: 'character-blue',
        companionName: '自己',
        coverPhotoId: 'photo-1',
        posterPhotoIds: ['photo-1', 'photo-2'],
        blocks: [
          { id: 'block-1', type: 'text', title: '台南', content: '准备公开一段内容', photoIds: ['photo-1'] },
          { id: 'photo-block-1', type: 'photo', photoId: 'photo-1', caption: '台南街景', relatedBlockId: 'block-1' },
        ],
        people: [],
      },
      version: 1,
    }, accountA);

    const otherDiary = await store.saveDiary({
      draftId: 'draft-share-2',
      title: '不应被串写的日记',
      summary: '保持原始可见性',
      location: '高雄',
      date: '2026.10.04',
      privacy: 'private',
      photoIds: ['photo-4', 'photo-5', 'photo-6'],
      version: 1,
    }, accountA);

    const visibilityCases = [
      { privacy: 'private', publicBlockIds: undefined },
      { privacy: 'anonymous', publicBlockIds: ['block-1'] },
      { privacy: 'public-likes', publicBlockIds: ['block-1'] },
      { privacy: 'public-comments', publicBlockIds: ['block-1'] },
    ] as const;

    for (const visibilityCase of visibilityCases) {
      await request(app.getHttpServer())
        .post('/api/sharing/project')
        .set('Authorization', accountAuthorization(accountA))
        .send({
          diaryId: diary.id,
          privacy: visibilityCase.privacy,
          publicBlockIds: visibilityCase.publicBlockIds,
        })
        .expect(201)
        .expect(({ body }) => {
          expect(body.data.diaryId).toBe(diary.id);
          expect(body.data.privacy).toBe(visibilityCase.privacy);
          expect(body.data.publicBlockIds).toEqual(visibilityCase.publicBlockIds);
        });

      await request(app.getHttpServer())
        .get(`/api/diaries/${diary.id}`)
        .set('Authorization', accountAuthorization(accountA))
        .expect(200)
        .expect(({ body }) => {
          expect(body.data.privacy).toBe(visibilityCase.privacy);
          expect(body.data.publicBlockIds).toEqual(visibilityCase.publicBlockIds);
        });

      await request(app.getHttpServer())
        .get(`/api/diaries/${otherDiary.id}`)
        .set('Authorization', accountAuthorization(accountA))
        .expect(200)
        .expect(({ body }) => {
          expect(body.data.id).toBe(otherDiary.id);
          expect(body.data.privacy).toBe('private');
          expect(body.data.publicBlockIds).toBeUndefined();
        });
    }

    const invalidVisibilityCases = [
      { privacy: 'anonymous' },
      { privacy: 'public-likes', publicBlockIds: [] },
      { privacy: 'public-comments', publicBlockIds: ['   '] },
      { privacy: 'anonymous', publicBlockIds: ['unknown-block'] },
      { privacy: 'public-likes', publicBlockIds: ['photo-block-1'] },
      { privacy: 'unknown-visibility', publicBlockIds: ['block-1'] },
    ];
    for (const invalidVisibility of invalidVisibilityCases) {
      await request(app.getHttpServer())
        .post('/api/sharing/project')
        .set('Authorization', accountAuthorization(accountA))
        .send({ diaryId: diary.id, ...invalidVisibility })
        .expect(400)
        .expect(({ body }) => {
          expect(body.error.code).toBe('invalid_input');
        });
    }

    await request(app.getHttpServer())
      .post('/api/sharing/project')
      .set('Authorization', accountAuthorization(accountB))
      .send({
        diaryId: diary.id,
        privacy: 'private',
      })
      .expect(403)
      .expect(({ body }) => {
        expect(body.error.code).toBe('permission_denied');
      });

    await request(app.getHttpServer())
      .get(`/api/diaries/${diary.id}`)
      .set('Authorization', accountAuthorization(accountA))
      .expect(200)
      .expect(({ body }) => {
        expect(body.data.privacy).toBe('public-comments');
        expect(body.data.publicBlockIds).toEqual(['block-1']);
      });

    await request(app.getHttpServer())
      .get(`/api/diaries/${diary.id}`)
      .set('Authorization', accountAuthorization(accountB))
      .expect(403)
      .expect(({ body }) => {
        expect(body.error.code).toBe('permission_denied');
      });
  });

  it('rejects unavailable and unknown diary types for new draft creation', async () => {
    await request(app.getHttpServer())
      .post('/api/drafts')
      .set('Authorization', accountAuthorization(accountA))
      .send({
        id: 'draft-work-creation',
        type: 'work',
        characterId: 'character-blue',
        selectedPhotoIds: ['photo-1', 'photo-2', 'photo-3'],
        privacy: 'private',
        version: 1,
      })
      .expect(400)
      .expect(({ body }) => {
        expect(body.error.code).toBe('invalid_input');
        expect(body.error.message).toBe('diary type is not available for creation');
      });

    await request(app.getHttpServer())
      .post('/api/drafts')
      .set('Authorization', accountAuthorization(accountA))
      .send({
        id: 'draft-unknown-creation',
        type: 'unknown',
        characterId: 'character-blue',
        selectedPhotoIds: ['photo-1', 'photo-2', 'photo-3'],
        privacy: 'private',
        version: 1,
      })
      .expect(400)
      .expect(({ body }) => {
        expect(body.error.code).toBe('invalid_input');
        expect(body.error.message).toBe('unsupported diary type');
      });
  });

  it('rejects unavailable and unknown characters for new draft creation', async () => {
    await request(app.getHttpServer())
      .post('/api/drafts')
      .set('Authorization', accountAuthorization(accountA))
      .send({
        id: 'draft-hidden-character',
        type: 'travel',
        characterId: 'character-red',
        selectedPhotoIds: ['photo-1', 'photo-2', 'photo-3'],
        privacy: 'private',
        version: 1,
      })
      .expect(400)
      .expect(({ body }) => {
        expect(body.error.code).toBe('invalid_input');
        expect(body.error.message).toBe('character is not available for creation');
      });

    await request(app.getHttpServer())
      .post('/api/drafts')
      .set('Authorization', accountAuthorization(accountA))
      .send({
        id: 'draft-unknown-character',
        type: 'travel',
        characterId: 'character-missing',
        selectedPhotoIds: ['photo-1', 'photo-2', 'photo-3'],
        privacy: 'private',
        version: 1,
      })
      .expect(400)
      .expect(({ body }) => {
        expect(body.error.code).toBe('invalid_input');
        expect(body.error.message).toBe('unsupported character id');
      });
  });

  it('rejects malformed draft fields before persistence and checks the account session first', async () => {
    const validDraft = {
      type: 'travel',
      characterId: 'character-blue',
      selectedPhotoIds: ['photo-1', 'photo-2', 'photo-3'],
      privacy: 'private',
      version: 1,
    };
    const malformedBodies = [
      { ...validDraft, id: 'draft-invalid-photo-list', selectedPhotoIds: 'photo-1' },
      { ...validDraft, id: 'draft-invalid-photo-entry', selectedPhotoIds: ['photo-1', 2] },
      { ...validDraft, id: 'draft-invalid-privacy', privacy: 'public' },
      { ...validDraft, id: 'draft-invalid-version', version: 1.5 },
      null,
    ];

    for (const body of malformedBodies) {
      await request(app.getHttpServer())
        .post('/api/drafts')
        .set('Authorization', accountAuthorization(accountA))
        .set('Content-Type', 'application/json')
        .send(JSON.stringify(body))
        .expect(400)
        .expect(({ body: responseBody }) => {
          expect(responseBody.error.code).toBe('invalid_input');
        });
    }

    await request(app.getHttpServer())
      .post('/api/drafts')
      .set('Content-Type', 'application/json')
      .send('null')
      .expect(400)
      .expect(({ body }) => {
        expect(body.error.code).toBe('account_session_invalid');
      });

    await request(app.getHttpServer())
      .get('/api/drafts')
      .set('Authorization', accountAuthorization(accountA))
      .expect(200)
      .expect(({ body }) => {
        expect(body.data).toEqual([]);
      });
  });

  it('preserves an existing travel draft when an invalid type overwrite is submitted', async () => {
    await request(app.getHttpServer())
      .post('/api/drafts')
      .set('Authorization', accountAuthorization(accountA))
      .send({
        id: 'draft-type-guard',
        type: 'travel',
        characterId: 'character-blue',
        selectedPhotoIds: ['photo-1', 'photo-2', 'photo-3'],
        privacy: 'private',
        version: 1,
      })
      .expect(201);

    await request(app.getHttpServer())
      .post('/api/drafts')
      .set('Authorization', accountAuthorization(accountA))
      .send({
        id: 'draft-type-guard',
        type: 'emotion',
        characterId: 'character-brown',
        selectedPhotoIds: ['photo-5', 'photo-6'],
        privacy: 'private',
        version: 2,
      })
      .expect(400)
      .expect(({ body }) => {
        expect(body.error.code).toBe('invalid_input');
        expect(body.error.message).toBe('diary type is not available for creation');
      });

    await request(app.getHttpServer())
      .get('/api/drafts/draft-type-guard')
      .set('Authorization', accountAuthorization(accountA))
      .expect(200)
      .expect(({ body }) => {
        expect(body.data.type).toBe('travel');
        expect(body.data.characterId).toBe('character-blue');
        expect(body.data.selectedPhotoIds).toEqual(['photo-1', 'photo-2', 'photo-3']);
      });
  });

  it('preserves an existing travel draft when an unavailable character overwrite is submitted', async () => {
    await request(app.getHttpServer())
      .post('/api/drafts')
      .set('Authorization', accountAuthorization(accountA))
      .send({
        id: 'draft-character-guard',
        type: 'travel',
        characterId: 'character-blue',
        selectedPhotoIds: ['photo-1', 'photo-2', 'photo-3'],
        privacy: 'private',
        version: 1,
      })
      .expect(201);

    await request(app.getHttpServer())
      .post('/api/drafts')
      .set('Authorization', accountAuthorization(accountA))
      .send({
        id: 'draft-character-guard',
        type: 'travel',
        characterId: 'character-red',
        selectedPhotoIds: ['photo-3', 'photo-4', 'photo-5'],
        privacy: 'private',
        version: 2,
      })
      .expect(400)
      .expect(({ body }) => {
        expect(body.error.code).toBe('invalid_input');
        expect(body.error.message).toBe('character is not available for creation');
      });

    await request(app.getHttpServer())
      .get('/api/drafts/draft-character-guard')
      .set('Authorization', accountAuthorization(accountA))
      .expect(200)
      .expect(({ body }) => {
        expect(body.data.characterId).toBe('character-blue');
        expect(body.data.selectedPhotoIds).toEqual(['photo-1', 'photo-2', 'photo-3']);
      });
  });

  it('allows legacy diary types when syncing an edit draft with source diary id', async () => {
    await request(app.getHttpServer())
      .post('/api/drafts')
      .set('Authorization', accountAuthorization(accountA))
      .send({
        id: 'draft-legacy-emotion',
        sourceDiaryId: 'diary-legacy-emotion',
        type: 'emotion',
        characterId: 'character-brown',
        selectedPhotoIds: ['photo-5', 'photo-6'],
        privacy: 'private',
        version: 1,
      })
      .expect(201)
      .expect(({ body }) => {
        expect(body.data.type).toBe('emotion');
        expect(body.data.sourceDiaryId).toBe('diary-legacy-emotion');
      });
  });

  it('allows legacy hidden characters when syncing an edit draft with source diary id', async () => {
    await request(app.getHttpServer())
      .post('/api/drafts')
      .set('Authorization', accountAuthorization(accountA))
      .send({
        id: 'draft-legacy-character',
        sourceDiaryId: 'diary-legacy-character',
        type: 'travel',
        characterId: 'character-red',
        selectedPhotoIds: ['photo-1', 'photo-2', 'photo-3'],
        privacy: 'private',
        version: 1,
      })
      .expect(201)
      .expect(({ body }) => {
        expect(body.data.characterId).toBe('character-red');
        expect(body.data.sourceDiaryId).toBe('diary-legacy-character');
      });
  });

  it('reuses the same travel draft when the same draft id is submitted twice', async () => {
    await request(app.getHttpServer())
      .post('/api/drafts')
      .set('Authorization', accountAuthorization(accountA))
      .send({
        id: 'draft-travel-reuse',
        type: 'travel',
        characterId: 'character-blue',
        selectedPhotoIds: ['photo-1', 'photo-2', 'photo-3'],
        privacy: 'private',
        version: 1,
      })
      .expect(201);

    await request(app.getHttpServer())
      .post('/api/drafts')
      .set('Authorization', accountAuthorization(accountA))
      .send({
        id: 'draft-travel-reuse',
        type: 'travel',
        characterId: 'character-green',
        selectedPhotoIds: ['photo-3', 'photo-4', 'photo-5'],
        privacy: 'private',
        version: 2,
      })
      .expect(201)
      .expect(({ body }) => {
        expect(body.data.id).toBe('draft-travel-reuse');
        expect(body.data.characterId).toBe('character-green');
        expect(body.data.selectedPhotoIds).toEqual(['photo-3', 'photo-4', 'photo-5']);
        expect(body.data.version).toBe(2);
      });

    await request(app.getHttpServer())
      .get('/api/drafts')
      .set('Authorization', accountAuthorization(accountA))
      .expect(200)
      .expect(({ body }) => {
        expect(body.data).toHaveLength(1);
        expect(body.data[0].id).toBe('draft-travel-reuse');
      });
  });

  it('publishes selected diary content to latest and withdraws it when the diary becomes private', async () => {
    const draft = await store.createDraft({
      id: 'draft-discovery-publish',
      type: 'travel',
      characterId: 'character-blue',
      selectedPhotoIds: ['photo-1', 'photo-2', 'photo-3'],
      privacy: 'private',
      version: 1,
    }, accountA);
    const saved = await request(app.getHttpServer())
      .post('/api/diaries/save')
      .set('Authorization', accountAuthorization(accountA))
      .send({
        draftId: draft.id,
        idempotencyKey: 'discovery-publish-save',
        title: '厦门海边散步',
        summary: '和海风一起慢下来。',
        location: '厦门市',
        date: '2026-10-20',
        privacy: 'private',
        photoIds: ['photo-1', 'photo-2', 'photo-3'],
        contentSnapshot: {
          type: 'travel',
          subtitle: '厦门',
          helperMessage: '',
          characterId: 'character-blue',
          companionName: '自己',
          coverPhotoId: 'photo-1',
          posterPhotoIds: ['photo-1', 'photo-2'],
          blocks: [
            { id: 'block-public', type: 'text', title: '海风', content: '沿着厦门海边慢慢走。' },
            { id: 'block-private', type: 'text', content: '这段只留给自己。' },
          ],
          people: [],
        },
        version: 1,
      })
      .expect(201);
    const diaryId = saved.body.data.diaryId as string;

    await request(app.getHttpServer())
      .post('/api/sharing/project')
      .set('Authorization', accountAuthorization(accountA))
      .send({ diaryId, privacy: 'public-comments', publicBlockIds: ['block-public'] })
      .expect(201);

    const story = await prisma.discoveryStory.findUnique({ where: { sourceDiaryId: diaryId } });
    expect(story).toMatchObject({
      ownerUserId: accountA,
      sourceDiaryVersion: 1,
      publicationStatus: 'published',
      title: '厦门海边散步',
      cityKey: '厦门',
      body: '沿着厦门海边慢慢走。',
    });
    expect(story?.body).not.toContain('这段只留给自己');

    const latest = await request(app.getHttpServer())
      .get('/api/discovery/stories')
      .query({ category: 'latest', page: '1', pageSize: '20' })
      .set('Authorization', accountAuthorization(accountB))
      .expect(200);
    expect(latest.body.data.items).toHaveLength(1);
    expect(latest.body.data.items[0].blocks).toMatchObject([{
      id: 'block-public',
      content: '沿着厦门海边慢慢走。',
      photos: [],
    }]);

    const sameCity = await request(app.getHttpServer())
      .get('/api/discovery/stories')
      .query({ category: 'same-city', city: '厦门市', page: '1', pageSize: '20' })
      .set('Authorization', accountAuthorization(accountB))
      .expect(200);
    expect(sameCity.body.data.items.map((item: { id: string }) => item.id)).toEqual([story?.id]);

    await request(app.getHttpServer())
      .post('/api/sharing/project')
      .set('Authorization', accountAuthorization(accountA))
      .send({ diaryId, privacy: 'private' })
      .expect(201);
    await request(app.getHttpServer())
      .get('/api/discovery/stories')
      .query({ category: 'latest', page: '1', pageSize: '20' })
      .set('Authorization', accountAuthorization(accountB))
      .expect(200)
      .expect(({ body }) => expect(body.data.items).toEqual([]));
    expect(await prisma.discoveryStory.findUnique({ where: { sourceDiaryId: diaryId } }))
      .toMatchObject({ publicationStatus: 'withdrawn', body: '', cityKey: '' });
  });

  it('publishes selected diary content to discovery and withdraws it when the diary becomes private', async () => {
    const saved = await store.saveDiary({
      draftId: 'draft-discovery-publish',
      title: '厦门海边散步',
      summary: '和海风一起慢下来。',
      location: '厦门市',
      date: '2026-10-20',
      privacy: 'private',
      photoIds: ['photo-1', 'photo-2', 'photo-3'],
      publicBlockIds: undefined,
      contentSnapshot: {
        type: 'travel',
        subtitle: '厦门',
        helperMessage: '',
        characterId: 'character-blue',
        companionName: '自己',
        coverPhotoId: 'photo-1',
        posterPhotoIds: ['photo-1', 'photo-2'],
        blocks: [
          { id: 'block-public', type: 'text', title: '海风', content: '沿着厦门海边慢慢走。' },
          { id: 'block-private', type: 'text', content: '这段只留给自己。' },
        ],
        people: [],
      },
      version: 1,
    }, accountA);
    const diaryId = saved.id;

    await request(app.getHttpServer())
      .post('/api/sharing/project')
      .set('Authorization', accountAuthorization(accountA))
      .send({ diaryId, privacy: 'public-comments', publicBlockIds: ['block-public'] })
      .expect(201);

    const story = await prisma.discoveryStory.findUnique({ where: { sourceDiaryId: diaryId } });
    expect(story).toMatchObject({
      ownerUserId: accountA,
      sourceDiaryVersion: 1,
      publicationStatus: 'published',
      title: '厦门海边散步',
      cityKey: '厦门',
      body: '沿着厦门海边慢慢走。',
    });
    expect(story?.body).not.toContain('这段只留给自己');

    const latest = await request(app.getHttpServer())
      .get('/api/discovery/stories')
      .query({ category: 'latest', page: '1', pageSize: '20' })
      .set('Authorization', accountAuthorization(accountB))
      .expect(200);
    expect(latest.body.data.items).toHaveLength(1);
    expect(latest.body.data.items[0].blocks).toMatchObject([{
      id: 'block-public',
      content: '沿着厦门海边慢慢走。',
      photos: [],
    }]);

    const sameCity = await request(app.getHttpServer())
      .get('/api/discovery/stories')
      .query({ category: 'same-city', city: '厦门市', page: '1', pageSize: '20' })
      .set('Authorization', accountAuthorization(accountB))
      .expect(200);
    expect(sameCity.body.data.items.map((item: { id: string }) => item.id)).toEqual([story?.id]);

    await request(app.getHttpServer())
      .post('/api/sharing/project')
      .set('Authorization', accountAuthorization(accountA))
      .send({ diaryId, privacy: 'private' })
      .expect(201);
    await request(app.getHttpServer())
      .get('/api/discovery/stories')
      .query({ category: 'latest', page: '1', pageSize: '20' })
      .set('Authorization', accountAuthorization(accountB))
      .expect(200)
      .expect(({ body }) => expect(body.data.items).toEqual([]));
    expect(await prisma.discoveryStory.findUnique({ where: { sourceDiaryId: diaryId } }))
      .toMatchObject({ publicationStatus: 'withdrawn', body: '', cityKey: '' });
  });

  it('moderates discovery with durable reports, notification retry and one-way account blocks', async () => {
    const server = app.getHttpServer();
    const actor = accountAuthorization(accountB);
    const author = accountAuthorization(accountA);
    const storyData = {
      ownerUserId: accountA, publicationStatus: 'published', publishedAt: new Date(),
      date: new Date(), title: 'Moderation fixture', authorDisplayName: 'Public author', coverUri: '',
      location: '香港', cityKey: '香港', body: 'Public text', likesEnabled: true,
    };
    const diary = await prisma.diary.create({
      data: {
        ownerUserId: accountA, draftId: randomUUID(), title: storyData.title, summary: '', date: new Date(),
        privacy: 'public-comments', photoIds: [], publicBlockIds: ['block-1'], version: 1,
        contentSnapshot: {
          type: 'travel', subtitle: '', helperMessage: '', characterId: 'character-blue', companionName: '',
          coverPhotoId: '', posterPhotoIds: [], blocks: [{ id: 'block-1', type: 'text', content: 'Public text' }], people: [],
        },
      },
    });
    const story = await prisma.discoveryStory.create({ data: { ...storyData, sourceDiaryId: diary.id, sourceDiaryVersion: 1 } });
    const second = await prisma.discoveryStory.create({ data: storyData });
    const actorStory = await prisma.discoveryStory.create({ data: { ...storyData, ownerUserId: accountB } });
    const base = `/api/discovery/stories/${story.id}`;
    await request(server).post(`${base}/report`).send({ reason: 'spam' }).expect(401);
    await request(server).post(`${base}/report`).set('Authorization', actor).send({ reason: 'invalid' }).expect(400);
    await request(server).post(`${base}/report`).set('Authorization', author).send({ reason: 'spam' }).expect(400);
    await request(server).put(`${base}/block-author`).set('Authorization', author).expect(400);
    for (const reason of ['spam', 'other']) {
      await request(server).post(`${base}/report`).set('Authorization', actor).send({ reason }).expect(201);
    }
    const report = await prisma.discoveryReport.findUniqueOrThrow({
      where: { reporterId_storyId: { reporterId: accountB, storyId: story.id } },
    });
    expect(report.reason).toBe('spam');
    expect(await prisma.authRateLimit.findUnique({ where: { id: `discovery:report:${accountB}` } }))
      .toMatchObject({ count: 1 });
    await prisma.authRateLimit.update({
      where: { id: `discovery:report:${accountB}` }, data: { count: 10 },
    });
    await request(server).post(`/api/discovery/stories/${second.id}/report`)
      .set('Authorization', actor).send({ reason: 'other' }).expect(429);
    await request(server).post(`${base}/report`).set('Authorization', actor).send({ reason: 'spam' }).expect(201);
    const mailer = app.get(DiscoveryReportMailer);
    sendModerationNotice.mockRejectedValueOnce(new Error('mock SMTP failure'));
    await mailer.deliver('moderation@example.test');
    expect(await prisma.discoveryReport.findUnique({ where: { id: report.id } })).toMatchObject({
      mailState: 'pending', mailAttempts: 1, nextMailAt: expect.any(Date),
    });
    await prisma.discoveryReport.update({ where: { id: report.id }, data: { nextMailAt: new Date(0) } });
    await mailer.deliver('moderation@example.test');
    expect(sendModerationNotice).toHaveBeenLastCalledWith('moderation@example.test', report.id);
    expect(await prisma.discoveryReport.findUnique({ where: { id: report.id } }))
      .toMatchObject({ mailState: 'sent', mailAttempts: 2 });
    for (const id of [story.id, second.id]) {
      await request(server).put(`/api/discovery/stories/${id}/block-author`).set('Authorization', actor).expect(200);
    }
    expect(await prisma.authRateLimit.findUnique({ where: { id: `discovery:block:${accountB}` } }))
      .toMatchObject({ count: 1 });
    const blocks = await request(server).get('/api/discovery/blocks').set('Authorization', actor).expect(200);
    const blockId: string = blocks.body.data.items[0].id;
    expect(blocks.body.data.items).toEqual([{ id: blockId, displayName: 'Public author', createdAt: expect.any(String) }]);
    await request(server).delete(`/api/discovery/blocks/${blockId}`).set('Authorization', author).expect(200);
    for (const query of [{ category: 'latest' }, { category: 'same-city', city: '香港', keyword: 'fixture' }]) {
      await request(server).get('/api/discovery/stories').query(query).set('Authorization', actor).expect(200)
        .expect(({ body }) => {
          expect(body.data.total).toBe(1);
          expect(body.data.items.map((row: { id: string }) => row.id)).toEqual([actorStory.id]);
        });
    }
    await request(server).get(base).set('Authorization', actor).expect(404);
    await request(server).put(`${base}/like`).set('Authorization', actor).send({ liked: true }).expect(404);
    await request(server).get(`/api/discovery/stories/${actorStory.id}`).set('Authorization', author).expect(200);
    await request(server).get(base).set('Authorization', author).expect(200);
    await request(server).get(base).set('Authorization', accountAuthorization(accountC)).expect(200);
    await request(server).delete(`/api/discovery/blocks/${blockId}`).set('Authorization', actor).expect(200);
    await request(server).get(base).set('Authorization', actor).expect(200);
    const dismissed = await prisma.discoveryReport.create({
      data: { reporterId: accountB, storyId: second.id, reason: 'other' },
    });
    expect(await moderateDiscovery(prisma, 'dismiss', dismissed.id, 'test-operator'))
      .toMatchObject({ resolution: 'dismissed', resolvedBy: 'test-operator' });
    await request(server).get(`/api/discovery/stories/${second.id}`).set('Authorization', actor).expect(200);
    expect(await moderateDiscovery(prisma, 'show', report.id)).toMatchObject({ publicStory: { title: story.title } });
    await moderateDiscovery(prisma, 'hide', report.id, 'test-operator');
    expect(await moderateDiscovery(prisma, 'show', report.id)).toMatchObject({ resolution: 'hidden', publicStory: null });
    await request(server).get(base).set('Authorization', actor).expect(404);
    await request(server).get(base).set('Authorization', author).expect(404);
    for (const privacy of ['private', 'public-comments']) {
      await request(server).post('/api/sharing/project').set('Authorization', author)
        .send({ diaryId: diary.id, privacy, ...(privacy === 'private' ? {} : { publicBlockIds: ['block-1'] }) })
        .expect(201);
    }
    await request(server).get(base).set('Authorization', actor).expect(404);
    await request(server).delete(`/api/diaries/${diary.id}`).set('Authorization', author).expect(200);
    expect(await prisma.discoveryReport.findUnique({ where: { id: report.id } })).toBeNull();
  });

  it('blocks anonymous discovery publication when selected photos cannot be masked', async () => {
    const saved = await store.saveDiary({
      draftId: 'draft-discovery-anonymous',
      title: '和小林的海边日记',
      summary: '海边散步。',
      location: '厦门市',
      date: '2026-10-20',
      privacy: 'private',
      photoIds: ['photo-1', 'photo-2', 'photo-3'],
      publicBlockIds: undefined,
      contentSnapshot: {
        type: 'travel',
        subtitle: '海边',
        helperMessage: '',
        characterId: 'character-blue',
        companionName: '小林',
        coverPhotoId: 'photo-1',
        posterPhotoIds: ['photo-1', 'photo-2'],
        blocks: [
          { id: 'block-public', type: 'text', content: '和小林在厦门散步。', photoIds: ['photo-1'] },
          { id: 'photo-public', type: 'photo', photoId: 'photo-1', caption: '小林看海', relatedBlockId: 'block-public' },
        ],
        people: [{ id: 'person-1', name: '小林', aliases: [], photoIds: ['photo-1'], avatarPhotoId: 'photo-1' }],
      },
      version: 1,
    }, accountA);

    await request(app.getHttpServer())
      .post('/api/sharing/project')
      .set('Authorization', accountAuthorization(accountA))
      .send({ diaryId: saved.id, privacy: 'anonymous', publicBlockIds: ['block-public'] })
      .expect(400)
      .expect(({ body }) => {
        expect(body.error.code).toBe('publication_blocked');
        expect(body.error.message).toContain('匿名照片遮挡目前不可用');
      });
    expect(await prisma.discoveryStory.count()).toBe(0);
    expect(await store.getDiary(saved.id, accountA)).toMatchObject({ privacy: 'private' });
  });

  it('reads published discovery snapshots and persists account-scoped idempotent likes', async () => {
    const publishedAt = new Date('2026-10-16T10:00:00.000Z');
    const stories = [
      {
        id: 'story-latest-new',
        ownerUserId: accountA,
        publicationStatus: 'published',
        title: '海港的傍晚',
        authorDisplayName: '小林',
        coverUri: 'file:///tmp/story-latest-new.png',
        date: new Date('2026-10-15T10:00:00.000Z'),
        location: '台南海港',
        body: '沿着海港慢慢散步。',
        likesEnabled: true,
        publishedAt,
        withdrawnAt: null,
      },
      {
        id: 'story-latest-old',
        ownerUserId: accountA,
        publicationStatus: 'published',
        title: '海港的清晨',
        authorDisplayName: '小周',
        coverUri: 'file:///tmp/story-latest-old.png',
        date: new Date('2026-10-14T10:00:00.000Z'),
        location: '台南海港',
        body: '清晨在海边看船只出发。',
        likesEnabled: true,
        publishedAt,
        withdrawnAt: null,
      },
      {
        id: 'story-unpublished',
        ownerUserId: accountA,
        publicationStatus: 'draft',
        title: '海港草稿',
        authorDisplayName: '小林',
        coverUri: 'file:///tmp/story-unpublished.png',
        date: new Date('2026-10-17T10:00:00.000Z'),
        location: '台南海港',
        body: '尚未发布。',
        likesEnabled: true,
        publishedAt: null,
        withdrawnAt: null,
      },
      {
        id: 'story-withdrawn',
        ownerUserId: accountA,
        publicationStatus: 'published',
        title: '海港已撤回',
        authorDisplayName: '小林',
        coverUri: 'file:///tmp/story-withdrawn.png',
        date: new Date('2026-10-18T10:00:00.000Z'),
        location: '台南海港',
        body: '已撤回。',
        likesEnabled: true,
        publishedAt,
        withdrawnAt: new Date('2026-10-16T11:00:00.000Z'),
      },
      {
        id: 'story-likes-disabled',
        ownerUserId: accountA,
        publicationStatus: 'published',
        title: '海港禁用互动',
        authorDisplayName: '小林',
        coverUri: 'file:///tmp/story-likes-disabled.png',
        date: new Date('2026-10-13T10:00:00.000Z'),
        location: '台南海港',
        body: '当前不可点赞。',
        likesEnabled: false,
        publishedAt,
        withdrawnAt: null,
      },
    ];
    for (const story of stories) {
      await prisma.discoveryStory.create({ data: story });
    }
    await prisma.discoveryLike.create({
      data: { storyId: 'story-latest-new', ownerUserId: accountB },
    });

    const listing = await request(app.getHttpServer())
      .get('/api/discovery/stories')
      .query({ category: 'latest', keyword: '海港', page: '1', pageSize: '10' })
      .set('Authorization', accountAuthorization(accountA))
      .expect(200);
    expect(listing.body.data.items.map((item: { id: string }) => item.id))
      .toEqual(['story-latest-new', 'story-latest-old', 'story-likes-disabled']);
    expect(listing.body.data.items[0]).toMatchObject({ likeCount: 1, liked: false });
    expect(listing.body.data.total).toBe(3);

    await request(app.getHttpServer())
      .get('/api/discovery/stories/story-latest-new')
      .set('Authorization', accountAuthorization(accountA))
      .expect(200)
      .expect(({ body }) => {
        expect(body.data).toMatchObject({
          id: 'story-latest-new',
          title: '海港的傍晚',
          author: '小林',
          body: '沿着海港慢慢散步。',
        });
      });
    await request(app.getHttpServer())
      .get('/api/discovery/stories/story-withdrawn')
      .set('Authorization', accountAuthorization(accountA))
      .expect(404)
      .expect(({ body }) => expect(body.error.code).toBe('not_found'));
    await request(app.getHttpServer())
      .get('/api/discovery/stories/story-unpublished')
      .set('Authorization', accountAuthorization(accountA))
      .expect(404)
      .expect(({ body }) => expect(body.error.code).toBe('not_found'));
    await request(app.getHttpServer())
      .get('/api/discovery/stories')
      .expect(401)
      .expect(({ body }) => expect(body.error.code).toBe('account_session_invalid'));

    for (let replay = 0; replay < 2; replay += 1) {
      await request(app.getHttpServer())
        .put('/api/discovery/stories/story-latest-new/like')
        .set('Authorization', accountAuthorization(accountA))
        .send({ liked: true })
        .expect(200)
        .expect(({ body }) => {
          expect(body.data).toMatchObject({
            storyId: 'story-latest-new',
            liked: true,
            likeCount: 2,
          });
        });
    }
    await request(app.getHttpServer())
      .put('/api/discovery/stories/story-latest-new/like')
      .set('Authorization', accountAuthorization(accountA))
      .send({ liked: false })
      .expect(200)
      .expect(({ body }) => {
        expect(body.data).toMatchObject({
          storyId: 'story-latest-new',
          liked: false,
          likeCount: 1,
        });
      });
    await request(app.getHttpServer())
      .put('/api/discovery/stories/story-likes-disabled/like')
      .set('Authorization', accountAuthorization(accountA))
      .send({ liked: true })
      .expect(409)
      .expect(({ body }) => expect(body.error.code).toBe('interaction_not_available'));

    const otherAccountDetail = await request(app.getHttpServer())
      .get('/api/discovery/stories/story-latest-new')
      .set('Authorization', accountAuthorization(accountB))
      .expect(200);
    expect(otherAccountDetail.body.data).toMatchObject({ liked: true, likeCount: 1 });

    await store.reset();
    expect(await prisma.discoveryStory.count()).toBe(0);
    expect(await prisma.discoveryLike.count()).toBe(0);
  });

  it('persists chat turns, explicit retries and account-scoped conversation history', async () => {
    const conversationId = 'chat-e2e-conversation-1';
    const requestId = 'chat-e2e-request-1';
    const beginBody = {
      requestId,
      userMessageId: 'chat-e2e-user-message-1',
      text: '今天沿着海边散步。',
    };

    const begun = await request(app.getHttpServer())
      .post(`/api/chat/conversations/${conversationId}/turns`)
      .set('Authorization', accountAuthorization(accountA))
      .send(beginBody)
      .expect(201);
    expect(begun.body.data).toMatchObject({
      id: conversationId,
      messages: [{ id: beginBody.userMessageId, role: 'user', text: beginBody.text }],
      turns: [{ requestId, sequence: 1, attempt: 1, status: 'pending' }],
    });

    const replayedBegin = await request(app.getHttpServer())
      .post(`/api/chat/conversations/${conversationId}/turns`)
      .set('Authorization', accountAuthorization(accountA))
      .send(beginBody)
      .expect(201);
    expect(replayedBegin.body.data.messages).toHaveLength(1);
    expect(replayedBegin.body.data.turns).toHaveLength(1);

    await request(app.getHttpServer())
      .post(`/api/chat/conversations/${conversationId}/turns/${requestId}/failure`)
      .set('Authorization', accountAuthorization(accountA))
      .send({ attempt: 1, failureCode: 'provider_failed' })
      .expect(201)
      .expect(({ body }) => {
        expect(body.data.turns[0]).toMatchObject({
          requestId,
          attempt: 1,
          status: 'failed',
          failureCode: 'provider_failed',
        });
      });

    await request(app.getHttpServer())
      .post(`/api/chat/conversations/${conversationId}/turns/${requestId}/retry`)
      .set('Authorization', accountAuthorization(accountA))
      .send({ nextAttempt: 2 })
      .expect(201)
      .expect(({ body }) => {
        expect(body.data.turns[0]).toMatchObject({
          requestId,
          attempt: 2,
          status: 'pending',
        });
      });

    await request(app.getHttpServer())
      .post(`/api/chat/conversations/${conversationId}/turns/${requestId}/reply`)
      .set('Authorization', accountAuthorization(accountA))
      .send({
        attempt: 2,
        assistantMessageId: 'chat-e2e-assistant-message-1',
        text: '海边的风景听起来很惬意。',
        source: 'mock',
      })
      .expect(201)
      .expect(({ body }) => {
        expect(body.data.turns[0]).toMatchObject({
          requestId,
          attempt: 2,
          status: 'completed',
          source: 'mock',
        });
        expect(body.data.messages.map((message: { role: string }) => message.role))
          .toEqual(['user', 'assistant']);
      });

    const history = await request(app.getHttpServer())
      .get(`/api/chat/conversations/${conversationId}`)
      .set('Authorization', accountAuthorization(accountA))
      .expect(200);
    expect(history.body.data.messages).toHaveLength(2);
    const ownerList = await request(app.getHttpServer())
      .get('/api/chat/conversations?page=1&pageSize=10')
      .set('Authorization', accountAuthorization(accountA))
      .expect(200);
    expect(ownerList.body.data).toMatchObject({
      total: 1,
      items: [{ id: conversationId, messageCount: 2 }],
    });
    const otherAccountList = await request(app.getHttpServer())
      .get('/api/chat/conversations?page=1&pageSize=10')
      .set('Authorization', accountAuthorization(accountB))
      .expect(200);
    expect(otherAccountList.body.data).toMatchObject({ total: 0, items: [] });
    await request(app.getHttpServer())
      .get(`/api/chat/conversations/${conversationId}`)
      .set('Authorization', accountAuthorization(accountB))
      .expect(403)
      .expect(({ body }) => expect(body.error.code).toBe('permission_denied'));

    await store.reset();
    expect(await prisma.chatConversation.count()).toBe(0);
    expect(await prisma.chatTurn.count()).toBe(0);
    expect(await prisma.chatMessage.count()).toBe(0);
  });

  it('persists provider anchor results and versioned corrections against a saved diary', async () => {
    const diaryId = 'anchor-e2e-diary-1';
    const sourceBlockId = 'anchor-e2e-text-1';
    const requestId = 'anchor-e2e-request-1';
    await prisma.diary.create({
      data: {
        id: diaryId,
        ownerUserId: accountA,
        draftId: 'anchor-e2e-draft-1',
        title: '海边散步',
        summary: '傍晚沿海边慢慢走。',
        location: '台南海港',
        date: new Date('2026-10-15T10:00:00.000Z'),
        privacy: 'private',
        photoIds: ['photo-1'],
        publicBlockIds: [],
        contentSnapshot: {
          type: 'travel',
          subtitle: '傍晚沿海边慢慢走。',
          helperMessage: '',
          characterId: 'character-blue',
          companionName: '自己',
          coverPhotoId: 'photo-1',
          posterPhotoIds: ['photo-1'],
          blocks: [
            { id: sourceBlockId, type: 'text', content: '沿着海港慢慢散步。' },
            { id: 'anchor-e2e-quote-1', type: 'quote', content: '把时间留给海风。' },
          ],
          people: [],
        },
        version: 1,
      },
    });

    const begin = await request(app.getHttpServer())
      .post('/api/anchors/extractions/begin')
      .set('Authorization', accountAuthorization(accountA))
      .send({ diaryId, diaryVersion: 1, requestId, attempt: 1 })
      .expect(201);
    expect(begin.body.data).toMatchObject({ diaryId, diaryVersion: 1, requestId, attempt: 1, status: 'pending' });

    const providerResult = {
      requestId,
      diaryId,
      diaryVersion: 1,
      source: 'provider',
      anchors: [{
        id: 'anchor-e2e-anchor-1',
        tagId: 'tag-seaside',
        sourceBlockId,
        excerpt: '沿着海港散步',
      }],
    };
    const completed = await request(app.getHttpServer())
      .post('/api/anchors/extractions/complete')
      .set('Authorization', accountAuthorization(accountA))
      .send({ attempt: 1, result: providerResult })
      .expect(201);
    expect(completed.body.data).toMatchObject({
      diaryId,
      requestId,
      status: 'succeeded',
      source: 'provider',
      anchors: [{ anchorId: 'anchor-e2e-anchor-1', sourceBlockId }],
    });

    await request(app.getHttpServer())
      .post('/api/anchors/extractions/complete')
      .set('Authorization', accountAuthorization(accountA))
      .send({ attempt: 1, result: providerResult })
      .expect(201);
    const anchors = await request(app.getHttpServer())
      .get('/api/anchors')
      .query({ tagId: 'tag-seaside', page: '1', pageSize: '10' })
      .set('Authorization', accountAuthorization(accountA))
      .expect(200);
    expect(anchors.body.data).toMatchObject({
      tagId: 'tag-seaside',
      total: 1,
      items: [{
        anchorId: 'anchor-e2e-anchor-1',
        sourceBlockId,
        diary: { id: diaryId, version: 1, title: '海边散步', coverPhotoId: 'photo-1' },
      }],
    });
    const otherAccountAnchors = await request(app.getHttpServer())
      .get('/api/anchors')
      .query({ tagId: 'tag-seaside', page: '1', pageSize: '10' })
      .set('Authorization', accountAuthorization(accountB))
      .expect(200);
    expect(otherAccountAnchors.body.data).toMatchObject({ total: 0, items: [] });

    const correctionInput = {
      diaryId,
      diaryVersion: 1,
      sourceBlockId,
      correction: '  海边散步让我放慢了脚步。  ',
      expectedVersion: 0,
      idempotencyKey: 'anchor-e2e-correction-command-1',
    };
    await request(app.getHttpServer())
      .put('/api/anchors/anchor-e2e-anchor-1/correction')
      .set('Authorization', accountAuthorization(accountA))
      .send(correctionInput)
      .expect(200)
      .expect(({ body }) => {
        expect(body.data).toMatchObject({
          diaryId,
          diaryVersion: 1,
          anchorId: 'anchor-e2e-anchor-1',
          sourceBlockId,
          correction: '海边散步让我放慢了脚步。',
          version: 1,
        });
      });
    const correction = await request(app.getHttpServer())
      .get('/api/anchors/anchor-e2e-anchor-1/correction')
      .query({ diaryId, diaryVersion: '1' })
      .set('Authorization', accountAuthorization(accountA))
      .expect(200);
    expect(correction.body.data).toMatchObject({
      diaryId,
      diaryVersion: 1,
      anchorId: 'anchor-e2e-anchor-1',
      sourceBlockId,
      correction: '海边散步让我放慢了脚步。',
      version: 1,
    });
    const feed = await request(app.getHttpServer())
      .get('/api/anchors/feed')
      .query({ tagId: 'tag-seaside', page: '1', pageSize: '10' })
      .set('Authorization', accountAuthorization(accountA))
      .expect(200);
    expect(feed.body).toMatchObject({
      version: 'memory-anchor-v1',
      data: {
        tagId: 'tag-seaside',
        total: 1,
        items: [{
          sourceType: 'diary',
          anchorId: 'anchor-e2e-anchor-1',
          excerpt: '沿着海港散步',
          correction: '海边散步让我放慢了脚步。',
          diary: { id: diaryId, version: 1, coverPhotoId: 'photo-1' },
          sourceBlockIds: [sourceBlockId],
        }],
      },
    });
    await request(app.getHttpServer())
      .get('/api/anchors/summary')
      .set('Authorization', accountAuthorization(accountB))
      .expect(200)
      .expect(({ body }) => expect(body.data.total).toBe(0));
    await request(app.getHttpServer())
      .get('/api/anchors/anchor-e2e-anchor-1/correction')
      .query({ diaryId, diaryVersion: '1' })
      .set('Authorization', accountAuthorization(accountB))
      .expect(403)
      .expect(({ body }) => expect(body.error.code).toBe('permission_denied'));

    await store.reset();
    expect(await prisma.diaryAnchor.count()).toBe(0);
    expect(await prisma.diaryAnchorExtraction.count()).toBe(0);
    expect(await prisma.anchorCorrection.count()).toBe(0);
    expect(await prisma.anchorCorrectionCommand.count()).toBe(0);
    expect(await prisma.chatDailyAnchor.count()).toBe(0);
    expect(await prisma.chatDailyAnchorSource.count()).toBe(0);
    expect(await prisma.chatAnchorCorrection.count()).toBe(0);
    expect(await prisma.chatAnchorCorrectionCommand.count()).toBe(0);
  });

  it('summarizes only new complete daily chats into one account-scoped anchor and correction', async () => {
    const provider = app.get(ArkMemoryAnchorProvider);
    const summarize = jest.spyOn(provider, 'summarize').mockResolvedValue({
      tagId: 'friends',
      excerpt: '小橘记得你提到老朋友时，语气里满是珍惜。',
    });
    const createTurn = async (input: {
      conversationId: string;
      requestId: string;
      userMessageId: string;
      assistantMessageId?: string;
      text: string;
      reply?: string;
      deviceLocalDate?: string;
    }) => {
      await request(app.getHttpServer())
        .post(`/api/chat/conversations/${input.conversationId}/turns`)
        .set('Authorization', accountAuthorization(accountA))
        .send({
          requestId: input.requestId,
          userMessageId: input.userMessageId,
          text: input.text,
          ...(input.deviceLocalDate ? { deviceLocalDate: input.deviceLocalDate } : {}),
        })
        .expect(201);
      if (input.reply) {
        await request(app.getHttpServer())
          .post(`/api/chat/conversations/${input.conversationId}/turns/${input.requestId}/reply`)
          .set('Authorization', accountAuthorization(accountA))
          .send({
            attempt: 1,
            assistantMessageId: input.assistantMessageId,
            text: input.reply,
            source: 'provider',
            providerRequestId: `test-provider-${input.requestId}`,
          })
          .expect(201);
      }
    };

    await createTurn({
      conversationId: 'chat-memory-day-one',
      requestId: 'chat-memory-turn-one',
      userMessageId: 'chat-memory-user-one',
      assistantMessageId: 'chat-memory-assistant-one',
      text: '今天见到了以前的同学。',
      reply: '见到老同学一定有很多回忆吧。',
      deviceLocalDate: '2026-01-01',
    });
    await createTurn({
      conversationId: 'chat-memory-day-two',
      requestId: 'chat-memory-turn-two',
      userMessageId: 'chat-memory-user-two',
      assistantMessageId: 'chat-memory-assistant-two',
      text: '我们聊起了以前一起旅行的事。',
      reply: '听起来那段旅程对你很特别。',
      deviceLocalDate: '2026-01-02',
    });
    await createTurn({
      conversationId: 'chat-memory-old-session',
      requestId: 'chat-memory-legacy-turn',
      userMessageId: 'chat-memory-legacy-user',
      assistantMessageId: 'chat-memory-legacy-assistant',
      text: '上线前的旧聊天不应被回填。',
      reply: '这条旧记录不应进入本功能。',
    });
    await createTurn({
      conversationId: 'chat-memory-pending-session',
      requestId: 'chat-memory-pending-turn',
      userMessageId: 'chat-memory-pending-user',
      text: '这条未完成的聊天不应被总结。',
      deviceLocalDate: '2026-01-01',
    });

    await app.get(ChatDailyAnchorService).processCompletedDate(accountA, '2026-01-03');

    expect(summarize).toHaveBeenCalledTimes(1);
    expect(summarize).toHaveBeenCalledWith({
      kind: 'chat',
      messages: [
        { role: 'user', content: '今天见到了以前的同学。' },
        { role: 'assistant', content: '见到老同学一定有很多回忆吧。' },
        { role: 'user', content: '我们聊起了以前一起旅行的事。' },
        { role: 'assistant', content: '听起来那段旅程对你很特别。' },
      ],
    });
    const batch = await prisma.chatDailyAnchor.findFirstOrThrow({
      where: { ownerUserId: accountA, status: 'succeeded' },
      include: { sources: true },
    });
    expect(batch).toMatchObject({
      sourceDateStart: '2026-01-01',
      sourceDateEnd: '2026-01-02',
      sourceCount: 4,
      tagId: 'friends',
      excerpt: '小橘记得你提到老朋友时，语气里满是珍惜。',
    });
    expect(batch.sources).toHaveLength(4);
    expect(batch.sources.some(source => source.messageId.includes('legacy'))).toBe(false);
    expect(batch.sources.some(source => source.messageId.includes('pending'))).toBe(false);

    const feed = await request(app.getHttpServer())
      .get('/api/anchors/feed')
      .query({ page: '1', pageSize: '10' })
      .set('Authorization', accountAuthorization(accountA))
      .expect(200);
    expect(feed.body).toMatchObject({
      version: 'memory-anchor-v1',
      data: {
        tagId: null,
        total: 1,
        items: [{
          sourceType: 'chat',
          anchorId: batch.anchorId,
          tagId: 'friends',
          excerpt: batch.excerpt,
          chat: { batchId: batch.id, sourceDateStart: '2026-01-01', sourceDateEnd: '2026-01-02' },
        }],
      },
    });
    expect(feed.body.data.items[0].chat.sourceMessages).toHaveLength(4);
    await request(app.getHttpServer())
      .get('/api/anchors/summary')
      .set('Authorization', accountAuthorization(accountA))
      .expect(200)
      .expect(({ body }) => expect(body.data.total).toBe(1));
    await request(app.getHttpServer())
      .get('/api/anchors/feed')
      .set('Authorization', accountAuthorization(accountB))
      .expect(200)
      .expect(({ body }) => expect(body.data.total).toBe(0));

    await request(app.getHttpServer())
      .put(`/api/anchors/${batch.anchorId}/chat-correction`)
      .set('Authorization', accountAuthorization(accountA))
      .send({
        anchorBatchId: batch.id,
        correction: '老朋友让这段旅程变得更有意义。',
        expectedVersion: 0,
        idempotencyKey: 'chat-memory-correction-1',
      })
      .expect(200)
      .expect(({ body }) => expect(body.data).toMatchObject({
        anchorId: batch.anchorId,
        anchorBatchId: batch.id,
        correction: '老朋友让这段旅程变得更有意义。',
        version: 1,
      }));
    const correctedFeed = await request(app.getHttpServer())
      .get('/api/anchors/feed')
      .query({ tagId: 'friends', page: '1', pageSize: '10' })
      .set('Authorization', accountAuthorization(accountA))
      .expect(200);
    expect(correctedFeed.body.data.items[0].correction).toBe('老朋友让这段旅程变得更有意义。');

    await app.get(ChatDailyAnchorService).processCompletedDate(accountA, '2026-01-03');
    expect(summarize).toHaveBeenCalledTimes(1);
    summarize.mockReset().mockRejectedValue(new MemoryAnchorProviderError('provider_failed'));
    await createTurn({
      conversationId: 'chat-memory-day-three',
      requestId: 'chat-memory-turn-three',
      userMessageId: 'chat-memory-user-three',
      assistantMessageId: 'chat-memory-assistant-three',
      text: '今天又聊起了老朋友。',
      reply: '听起来这段友情一直很重要。',
      deviceLocalDate: '2026-01-03',
    });
    await app.get(ChatDailyAnchorService).processCompletedDate(accountA, '2026-01-04');
    expect(summarize).toHaveBeenCalledTimes(3);
    const failedBatch = await prisma.chatDailyAnchor.findFirstOrThrow({
      where: { ownerUserId: accountA, status: 'failed' },
    });
    expect(failedBatch).toMatchObject({ attempt: 3, failureCode: 'provider_failed' });
    const summary = await request(app.getHttpServer())
      .get('/api/anchors/summary')
      .set('Authorization', accountAuthorization(accountA))
      .expect(200);
    expect(summary.body.data.total).toBe(1);
    summarize.mockRestore();
  }, 20_000);

  it('supports generation job create and polling', async () => {
    await request(app.getHttpServer())
      .post('/api/drafts')
      .set('Authorization', accountAuthorization(accountA))
      .send({
        id: 'draft-remote-1',
        type: 'travel',
        characterId: 'character-blue',
        selectedPhotoIds: ['photo-1', 'photo-2', 'photo-3'],
        privacy: 'private',
        version: 2,
      })
      .expect(201);

    const created = await postGenerationJob({
      draftId: 'draft-remote-1',
      draftVersion: 2,
      idempotencyKey: 'draft-remote-1-round-2',
    }, accountA);

    expect(created.body.data.jobId).toBeTruthy();

    const completed = await waitForGenerationCompletion(app.getHttpServer(), created.body.data.jobId, accountA);
    expect(completed.body.data.draftId).toBe('draft-remote-1');
    expect(completed.body.data.idempotencyKey).toBe('draft-remote-1-round-2');
    expect(completed.body.data.status).toBe('succeeded');
    expect(completed.body.data.stage).toBe('completed');
    expect(completed.body.data.result.title).toContain('把旅程写成一页');
    expect(completed.body.data.result.coverPhotoId).toBe('photo-1');
    const textBlocks = completed.body.data.result.blocks.filter((block: { type: string }) => block.type === 'text');
    expect(textBlocks).toHaveLength(3);
    expect(textBlocks.map((block: { photoIds: string[] }) => block.photoIds)).toEqual([
      ['photo-1'],
      ['photo-2'],
      ['photo-3'],
    ]);
    expect(completed.body.data.result.blocks.some((block: { type: string }) => block.type === 'quote')).toBe(false);
  });

  it('reuses generation jobs only when an idempotency key matches the original draft and version', async () => {
    for (const id of ['draft-idempotency-a', 'draft-idempotency-b']) {
      await request(app.getHttpServer())
        .post('/api/drafts')
        .set('Authorization', accountAuthorization(accountA))
        .send({
          id,
          type: 'travel',
          characterId: 'character-blue',
          selectedPhotoIds: ['photo-1', 'photo-2', 'photo-3'],
          privacy: 'private',
          version: 1,
        })
        .expect(201);
    }

    const input = {
      draftId: 'draft-idempotency-a',
      draftVersion: 1,
      idempotencyKey: 'generation-idempotency-key',
    };
    const [first, concurrentRetry] = await Promise.all([
      postGenerationJob(input, accountA),
      postGenerationJob(input, accountA),
    ]);

    expect(first.status).toBe(201);
    expect(concurrentRetry.status).toBe(201);
    expect(concurrentRetry.body.data.jobId).toBe(first.body.data.jobId);

    const sameRequest = await postGenerationJob(input, accountA);
    expect(sameRequest.body.data.jobId).toBe(first.body.data.jobId);

    for (const conflictingInput of [
      { ...input, draftId: 'draft-idempotency-b' },
      { ...input, draftVersion: 2 },
    ]) {
      const conflict = await postGenerationJob(conflictingInput, accountA, undefined, 409);
      expect(conflict.body.error.code).toBe('version_conflict');
      expect(conflict.body.error.retryable).toBe(false);
    }
  });

  it('parses openai-compatible provider content arrays with fenced JSON through the generation job flow', async () => {
    process.env.AI_PROVIDER = 'openai-compatible';
    process.env.AI_PROVIDER_BASE_URL = 'https://api.openai.com/v1';
    process.env.AI_PROVIDER_MODEL = 'gpt-test';
    process.env.AI_PROVIDER_API_KEY = 'test-key';
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        choices: [
          {
            message: {
              content: [
                {
                  type: 'text',
                  text: [
                    '```json',
                    '{',
                    '  "title": "海风把旅程写成一页",',
                    '  "summary": "把沿海散步的片段整理成可继续编辑的结果。",',
                    '  "location": "台南",',
                    '  "date": "2026.10.13",',
                    '  "companionName": "自己",',
                    '  "coverPhotoId": "photo-8",',
                    '  "posterPhotoIds": ["photo-8", "photo-9"],',
                    '  "blocks": [',
                    '    {',
                    '      "id": "provider-block-1",',
                    '      "type": "text",',
                    '      "content": "海风从傍晚一路吹到夜灯亮起。",',
                    '      "photoIds": ["photo-8"]',
                    '    },',
                    '    {',
                    '      "id": "provider-block-2",',
                    '      "type": "text",',
                    '      "content": "沿着照片里的线索继续向前。",',
                    '      "photoIds": ["photo-9"]',
                    '    },',
                    '    {',
                    '      "id": "provider-block-3",',
                    '      "type": "text",',
                    '      "content": "最后一张照片为旅程收好尾声。",',
                    '      "photoIds": ["photo-10"]',
                    '    }',
                    '  ]',
                    '}',
                    '```',
                  ].join('\n'),
                },
              ],
            },
          },
        ],
      }),
    }) as unknown as typeof fetch;

    await request(app.getHttpServer())
      .post('/api/drafts')
      .set('Authorization', accountAuthorization(accountA))
      .send({
        id: 'draft-provider-content-array',
        type: 'travel',
        characterId: 'character-blue',
        selectedPhotoIds: ['photo-8', 'photo-9', 'photo-10'],
        privacy: 'private',
        version: 1,
      })
      .expect(201);

    const created = await postGenerationJob({
      draftId: 'draft-provider-content-array',
      draftVersion: 1,
      idempotencyKey: 'draft-provider-content-array-round-1',
    }, accountA);

    const completed = await waitForGenerationCompletion(app.getHttpServer(), created.body.data.jobId, accountA);
    expect(completed.body.data.status).toBe('succeeded');
    expect(completed.body.data.result.title).toBe('海风把旅程写成一页');
    expect(completed.body.data.result.coverPhotoId).toBe('photo-8');
    expect(completed.body.data.result.posterPhotoIds).toEqual(['photo-8', 'photo-9']);
    expect(completed.body.data.result.blocks).toEqual([
      {
        id: 'provider-block-1',
        type: 'text',
        content: '海风从傍晚一路吹到夜灯亮起。',
        photoIds: ['photo-8'],
      },
      {
        id: 'provider-block-2',
        type: 'text',
        content: '沿着照片里的线索继续向前。',
        photoIds: ['photo-9'],
      },
      {
        id: 'provider-block-3',
        type: 'text',
        content: '最后一张照片为旅程收好尾声。',
        photoIds: ['photo-10'],
      },
    ]);
  });

  it('retries retryable provider failures once before succeeding', async () => {
    process.env.AI_PROVIDER = 'openai-compatible';
    process.env.AI_PROVIDER_BASE_URL = 'https://api.openai.com/v1';
    process.env.AI_PROVIDER_MODEL = 'gpt-test';
    process.env.AI_PROVIDER_API_KEY = 'test-key';
    process.env.AI_PROVIDER_MAX_ATTEMPTS = '2';
    let requestCount = 0;
    global.fetch = jest.fn().mockImplementation(async () => {
      requestCount += 1;
      if (requestCount === 1) {
        return {
          ok: false,
          status: 503,
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  title: '真实 provider 成功结果',
                  summary: '第二次尝试后返回结构化结果。',
                  location: '台南',
                  date: '2026.10.13',
                  companionName: '自己',
                  coverPhotoId: 'photo-1',
                  posterPhotoIds: ['photo-1', 'photo-2'],
                  blocks: [
                    {
                      id: 'provider-block-1',
                      type: 'text',
                      content: '这是一段来自 provider 的正文。',
                        photoIds: ['photo-1'],
                      },
                      {
                        id: 'provider-block-2',
                        type: 'text',
                        content: '第二张照片延续着同一趟旅程。',
                        photoIds: ['photo-2'],
                      },
                      {
                        id: 'provider-block-3',
                        type: 'text',
                        content: '第三张照片为这段行程自然收尾。',
                        photoIds: ['photo-3'],
                    },
                  ],
                }),
              },
            },
          ],
        }),
      };
    }) as unknown as typeof fetch;

    await request(app.getHttpServer())
      .post('/api/drafts')
      .set('Authorization', accountAuthorization(accountA))
      .send({
        id: 'draft-provider-retry',
        type: 'travel',
        characterId: 'character-blue',
        selectedPhotoIds: ['photo-1', 'photo-2', 'photo-3'],
        privacy: 'private',
        version: 1,
      })
      .expect(201);

    const created = await postGenerationJob({
      draftId: 'draft-provider-retry',
      draftVersion: 1,
      idempotencyKey: 'draft-provider-retry-round-1',
    }, accountA);

    const completed = await waitForGenerationCompletion(app.getHttpServer(), created.body.data.jobId, accountA);
    expect(requestCount).toBe(2);
    expect(completed.body.data.status).toBe('succeeded');
    expect(completed.body.data.attemptCount).toBe(2);
    expect(completed.body.data.maxAttempts).toBe(2);
    expect(completed.body.data.errorCode).toBeUndefined();
    expect(completed.body.data.errorMessage).toBeUndefined();
  });

  it('retries retryable provider timeouts once before succeeding on the same generation job', async () => {
    process.env.AI_PROVIDER = 'openai-compatible';
    process.env.AI_PROVIDER_BASE_URL = 'https://api.openai.com/v1';
    process.env.AI_PROVIDER_MODEL = 'gpt-test';
    process.env.AI_PROVIDER_API_KEY = 'test-key';
    process.env.AI_PROVIDER_MAX_ATTEMPTS = '2';
    process.env.AI_PROVIDER_TIMEOUT_MS = '1';
    let requestCount = 0;
    global.fetch = jest.fn().mockImplementation(async () => {
      requestCount += 1;
      if (requestCount === 1) {
        throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  title: '超时重试后的成功结果',
                  summary: '第一次超时后，第二次尝试返回结构化结果。',
                  location: '台南',
                  date: '2026.10.13',
                  companionName: '自己',
                  coverPhotoId: 'photo-1',
                  posterPhotoIds: ['photo-1', 'photo-2'],
                  blocks: [
                    {
                      id: 'provider-block-timeout-retry',
                      type: 'text',
                      content: '第二次尝试后生成成功。',
                        photoIds: ['photo-1'],
                      },
                      {
                        id: 'provider-block-timeout-retry-2',
                        type: 'text',
                        content: '第二张照片延续着同一趟旅程。',
                        photoIds: ['photo-2'],
                      },
                      {
                        id: 'provider-block-timeout-retry-3',
                        type: 'text',
                        content: '第三张照片为这段行程自然收尾。',
                        photoIds: ['photo-3'],
                    },
                  ],
                }),
              },
            },
          ],
        }),
      };
    }) as unknown as typeof fetch;

    await request(app.getHttpServer())
      .post('/api/drafts')
      .set('Authorization', accountAuthorization(accountA))
      .send({
        id: 'draft-provider-timeout-retry',
        type: 'travel',
        characterId: 'character-blue',
        selectedPhotoIds: ['photo-1', 'photo-2', 'photo-3'],
        privacy: 'private',
        version: 1,
      })
      .expect(201);

    const created = await postGenerationJob({
      draftId: 'draft-provider-timeout-retry',
      draftVersion: 1,
      idempotencyKey: 'draft-provider-timeout-retry-round-1',
    }, accountA);

    const completed = await waitForGenerationCompletion(app.getHttpServer(), created.body.data.jobId, accountA);
    expect(requestCount).toBe(2);
    expect(completed.body.data.status).toBe('succeeded');
    expect(completed.body.data.attemptCount).toBe(2);
    expect(completed.body.data.maxAttempts).toBe(2);
    expect(completed.body.data.errorCode).toBeUndefined();
    expect(completed.body.data.errorMessage).toBeUndefined();
  });

  it('retries retryable provider network failures once before succeeding on the same generation job', async () => {
    process.env.AI_PROVIDER = 'openai-compatible';
    process.env.AI_PROVIDER_BASE_URL = 'https://api.openai.com/v1';
    process.env.AI_PROVIDER_MODEL = 'gpt-test';
    process.env.AI_PROVIDER_API_KEY = 'test-key';
    process.env.AI_PROVIDER_MAX_ATTEMPTS = '2';
    let requestCount = 0;
    global.fetch = jest.fn().mockImplementation(async () => {
      requestCount += 1;
      if (requestCount === 1) {
        throw Object.assign(new TypeError('fetch failed'), {
          cause: { code: 'ECONNRESET' },
        });
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  title: '网络重试后的成功结果',
                  summary: '第一次连接抖动后，第二次尝试返回结构化结果。',
                  location: '台南',
                  date: '2026.10.13',
                  companionName: '自己',
                  coverPhotoId: 'photo-1',
                  posterPhotoIds: ['photo-1', 'photo-2'],
                  blocks: [
                    {
                      id: 'provider-block-network-retry',
                      type: 'text',
                      content: '连接恢复后，生成任务继续在同一 job 上成功完成。',
                        photoIds: ['photo-1'],
                      },
                      {
                        id: 'provider-block-network-retry-2',
                        type: 'text',
                        content: '第二张照片延续着同一趟旅程。',
                        photoIds: ['photo-2'],
                      },
                      {
                        id: 'provider-block-network-retry-3',
                        type: 'text',
                        content: '第三张照片为这段行程自然收尾。',
                        photoIds: ['photo-3'],
                    },
                  ],
                }),
              },
            },
          ],
        }),
      };
    }) as unknown as typeof fetch;

    await request(app.getHttpServer())
      .post('/api/drafts')
      .set('Authorization', accountAuthorization(accountA))
      .send({
        id: 'draft-provider-network-retry',
        type: 'travel',
        characterId: 'character-blue',
        selectedPhotoIds: ['photo-1', 'photo-2', 'photo-3'],
        privacy: 'private',
        version: 1,
      })
      .expect(201);

    const created = await postGenerationJob({
      draftId: 'draft-provider-network-retry',
      draftVersion: 1,
      idempotencyKey: 'draft-provider-network-retry-round-1',
    }, accountA);

    const completed = await waitForGenerationCompletion(app.getHttpServer(), created.body.data.jobId, accountA);
    expect(requestCount).toBe(2);
    expect(completed.body.data.status).toBe('succeeded');
    expect(completed.body.data.attemptCount).toBe(2);
    expect(completed.body.data.maxAttempts).toBe(2);
    expect(completed.body.data.errorCode).toBeUndefined();
    expect(completed.body.data.errorMessage).toBeUndefined();
  });

  it('records malformed provider success payloads as non-retryable generation failures', async () => {
    process.env.AI_PROVIDER = 'openai-compatible';
    process.env.AI_PROVIDER_BASE_URL = 'https://api.openai.com/v1';
    process.env.AI_PROVIDER_MODEL = 'gpt-test';
    process.env.AI_PROVIDER_API_KEY = 'test-key';
    process.env.AI_PROVIDER_MAX_ATTEMPTS = '2';
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        choices: [
          {
            message: {
              content: JSON.stringify({
                title: '不合法的结果',
                summary: '引用了未选中的照片。',
                location: '台南',
                date: '2026.10.13',
                companionName: '自己',
                coverPhotoId: 'photo-8',
                posterPhotoIds: ['photo-8'],
                blocks: [
                  {
                    id: 'provider-block-invalid-photo',
                    type: 'photo',
                    photoId: 'photo-999',
                    caption: '不应该通过的照片引用',
                  },
                ],
              }),
            },
          },
        ],
      }),
    }) as unknown as typeof fetch;

    await request(app.getHttpServer())
      .post('/api/drafts')
      .set('Authorization', accountAuthorization(accountA))
      .send({
        id: 'draft-provider-malformed-success',
        type: 'travel',
        characterId: 'character-blue',
        selectedPhotoIds: ['photo-8', 'photo-9', 'photo-10'],
        privacy: 'private',
        version: 1,
      })
      .expect(201);

    const created = await postGenerationJob({
      draftId: 'draft-provider-malformed-success',
      draftVersion: 1,
      idempotencyKey: 'draft-provider-malformed-success-round-1',
    }, accountA);

    for (let attempt = 0; attempt < 20; attempt += 1) {
      const failed = await request(app.getHttpServer())
        .get(`/api/generation/jobs/${created.body.data.jobId}`)
        .set('Authorization', accountAuthorization(accountA))
        .expect(200);
      if (failed.body.data.status === 'failed') {
        expect(failed.body.data.attemptCount).toBe(1);
        expect(failed.body.data.maxAttempts).toBe(2);
        expect(failed.body.data.errorCode).toBe('provider_failed');
        expect(failed.body.data.errorMessage).toBe('photo block references a photo outside the selected set');
        expect(failed.body.data.retryable).toBe(false);
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }

    throw new Error('generation job with malformed provider payload did not fail in time');
  });

  it('records duplicate provider person IDs as a non-retryable generation failure', async () => {
    process.env.AI_PROVIDER = 'openai-compatible';
    process.env.AI_PROVIDER_BASE_URL = 'https://api.openai.com/v1';
    process.env.AI_PROVIDER_MODEL = 'gpt-test';
    process.env.AI_PROVIDER_API_KEY = 'test-key';
    process.env.AI_PROVIDER_MAX_ATTEMPTS = '2';
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        choices: [
          {
            message: {
              content: JSON.stringify({
                title: '旅途中的同行者',
                summary: '人物候选具备不同照片关系。',
                location: '台南',
                date: '2026.10.13',
                companionName: '同行人',
                coverPhotoId: 'photo-8',
                posterPhotoIds: ['photo-8', 'photo-9'],
                blocks: [
                  {
                    id: 'provider-block-duplicate-person',
                    type: 'text',
                    content: '我们一起走过了海边。',
                    photoIds: ['photo-8'],
                  },
                  {
                    id: 'provider-block-duplicate-person-2',
                    type: 'text',
                    content: '第二张照片延续旅途。',
                    photoIds: ['photo-9'],
                  },
                  {
                    id: 'provider-block-duplicate-person-3',
                    type: 'text',
                    content: '第三张照片收住旅途。',
                    photoIds: ['photo-10'],
                  },
                ],
                people: [
                  { id: 'person-duplicate', name: '同行者甲', photoIds: ['photo-8'], avatarPhotoId: 'photo-8' },
                  { id: 'person-duplicate', name: '同行者乙', photoIds: ['photo-9'], avatarPhotoId: 'photo-9' },
                ],
              }),
            },
          },
        ],
      }),
    }) as unknown as typeof fetch;

    await request(app.getHttpServer())
      .post('/api/drafts')
      .set('Authorization', accountAuthorization(accountA))
      .send({
        id: 'draft-provider-duplicate-person-ids',
        type: 'travel',
        characterId: 'character-blue',
        selectedPhotoIds: ['photo-8', 'photo-9', 'photo-10'],
        privacy: 'private',
        version: 1,
      })
      .expect(201);

    const created = await postGenerationJob({
      draftId: 'draft-provider-duplicate-person-ids',
      draftVersion: 1,
      idempotencyKey: 'draft-provider-duplicate-person-ids-round-1',
    }, accountA);

    for (let attempt = 0; attempt < 20; attempt += 1) {
      const response = await request(app.getHttpServer())
        .get(`/api/generation/jobs/${created.body.data.jobId}`)
        .set('Authorization', accountAuthorization(accountA))
        .expect(200);
      if (response.body.data.status === 'failed') {
        expect(response.body.data.attemptCount).toBe(1);
        expect(response.body.data.maxAttempts).toBe(2);
        expect(response.body.data.errorCode).toBe('provider_failed');
        expect(response.body.data.errorMessage).toBe('provider people contain duplicate person IDs');
        expect(response.body.data.retryable).toBe(false);
        expect(response.body.data.result).toBeUndefined();
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }

    throw new Error('generation job with duplicate provider person IDs did not fail in time');
  });

  it('rejects unselected text block photo references on the generation job', async () => {
    process.env.AI_PROVIDER = 'openai-compatible';
    process.env.AI_PROVIDER_BASE_URL = 'https://api.openai.com/v1';
    process.env.AI_PROVIDER_MODEL = 'gpt-test';
    process.env.AI_PROVIDER_API_KEY = 'test-key';
    process.env.AI_PROVIDER_MAX_ATTEMPTS = '2';
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        choices: [
          {
            message: {
              content: JSON.stringify({
                title: '引用范围错误',
                summary: '普通段落引用了未选择的照片。',
                location: '台南',
                date: '2026.10.13',
                companionName: '自己',
                coverPhotoId: 'photo-8',
                posterPhotoIds: ['photo-8'],
                blocks: [
                  {
                    id: 'provider-block-invalid-text-photo',
                    type: 'text',
                    content: '这段内容不应关联未选择的照片。',
                    photoIds: ['photo-999'],
                  },
                ],
              }),
            },
          },
        ],
      }),
    }) as unknown as typeof fetch;

    await request(app.getHttpServer())
      .post('/api/drafts')
      .set('Authorization', accountAuthorization(accountA))
      .send({
        id: 'draft-provider-invalid-text-photo',
        type: 'travel',
        characterId: 'character-blue',
        selectedPhotoIds: ['photo-8', 'photo-9', 'photo-10'],
        privacy: 'private',
        version: 1,
      })
      .expect(201);

    const created = await postGenerationJob({
      draftId: 'draft-provider-invalid-text-photo',
      draftVersion: 1,
      idempotencyKey: 'draft-provider-invalid-text-photo-round-1',
    }, accountA);

    for (let attempt = 0; attempt < 20; attempt += 1) {
      const failed = await request(app.getHttpServer())
        .get(`/api/generation/jobs/${created.body.data.jobId}`)
        .set('Authorization', accountAuthorization(accountA))
        .expect(200);
      if (failed.body.data.status === 'failed') {
        expect(failed.body.data.attemptCount).toBe(1);
        expect(failed.body.data.maxAttempts).toBe(2);
        expect(failed.body.data.errorCode).toBe('provider_failed');
        expect(failed.body.data.errorMessage).toBe(
          'text block photoIds references a photo outside the selected set',
        );
        expect(failed.body.data.retryable).toBe(false);
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }

    throw new Error('generation job with unselected text photo reference did not fail in time');
  });

  it('rejects unselected photo references in malformed people on the generation job', async () => {
    process.env.AI_PROVIDER = 'openai-compatible';
    process.env.AI_PROVIDER_BASE_URL = 'https://api.openai.com/v1';
    process.env.AI_PROVIDER_MODEL = 'gpt-test';
    process.env.AI_PROVIDER_API_KEY = 'test-key';
    process.env.AI_PROVIDER_MAX_ATTEMPTS = '2';
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        choices: [
          {
            message: {
              content: JSON.stringify({
                title: '人物引用范围错误',
                summary: '无效人物候选引用了未选择的照片。',
                location: '台南',
                date: '2026.10.13',
                companionName: '自己',
                coverPhotoId: 'photo-8',
                posterPhotoIds: ['photo-8'],
                blocks: [
                  {
                    id: 'provider-block-valid',
                    type: 'text',
                    content: '海风把散步的片段留在傍晚。',
                    photoIds: ['photo-8'],
                  },
                  {
                    id: 'provider-block-valid-2',
                    type: 'text',
                    content: '下一张照片继续着相同的行程。',
                    photoIds: ['photo-9'],
                  },
                  {
                    id: 'provider-block-valid-3',
                    type: 'text',
                    content: '最后一张照片为旅程收尾。',
                    photoIds: ['photo-10'],
                  },
                ],
                people: [{
                  name: '同行者',
                  photoIds: ['photo-999'],
                  avatarPhotoId: 'photo-8',
                }],
              }),
            },
          },
        ],
      }),
    }) as unknown as typeof fetch;

    await request(app.getHttpServer())
      .post('/api/drafts')
      .set('Authorization', accountAuthorization(accountA))
      .send({
        id: 'draft-provider-invalid-malformed-person-photo',
        type: 'travel',
        characterId: 'character-blue',
        selectedPhotoIds: ['photo-8', 'photo-9', 'photo-10'],
        privacy: 'private',
        version: 1,
      })
      .expect(201);

    const created = await postGenerationJob({
      draftId: 'draft-provider-invalid-malformed-person-photo',
      draftVersion: 1,
      idempotencyKey: 'draft-provider-invalid-malformed-person-photo-round-1',
    }, accountA);

    for (let attempt = 0; attempt < 20; attempt += 1) {
      const failed = await request(app.getHttpServer())
        .get(`/api/generation/jobs/${created.body.data.jobId}`)
        .set('Authorization', accountAuthorization(accountA))
        .expect(200);
      if (failed.body.data.status === 'failed') {
        expect(failed.body.data.attemptCount).toBe(1);
        expect(failed.body.data.maxAttempts).toBe(2);
        expect(failed.body.data.errorCode).toBe('provider_failed');
        expect(failed.body.data.errorMessage).toBe(
          'person photoIds references a photo outside the selected set',
        );
        expect(failed.body.data.retryable).toBe(false);
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }

    throw new Error('generation job with malformed person photo reference did not fail in time');
  });

  it('rejects malformed generation block entries on the generation job', async () => {
    process.env.AI_PROVIDER = 'openai-compatible';
    process.env.AI_PROVIDER_BASE_URL = 'https://api.openai.com/v1';
    process.env.AI_PROVIDER_MODEL = 'gpt-test';
    process.env.AI_PROVIDER_API_KEY = 'test-key';
    process.env.AI_PROVIDER_MAX_ATTEMPTS = '2';
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        choices: [
          {
            message: {
              content: JSON.stringify({
                title: '结构错误的结果',
                summary: '正文数组包含无效元素。',
                location: '台南',
                date: '2026.10.13',
                companionName: '自己',
                coverPhotoId: 'photo-8',
                posterPhotoIds: ['photo-8'],
                blocks: [
                  null,
                  {
                    id: 'provider-block-valid',
                    type: 'text',
                    content: '有效段落不能掩盖同一结果中的结构错误。',
                    photoIds: ['photo-8'],
                  },
                ],
              }),
            },
          },
        ],
      }),
    }) as unknown as typeof fetch;

    await request(app.getHttpServer())
      .post('/api/drafts')
      .set('Authorization', accountAuthorization(accountA))
      .send({
        id: 'draft-provider-invalid-block-entry',
        type: 'travel',
        characterId: 'character-blue',
        selectedPhotoIds: ['photo-8', 'photo-9', 'photo-10'],
        privacy: 'private',
        version: 1,
      })
      .expect(201);

    const created = await postGenerationJob({
      draftId: 'draft-provider-invalid-block-entry',
      draftVersion: 1,
      idempotencyKey: 'draft-provider-invalid-block-entry-round-1',
    }, accountA);

    for (let attempt = 0; attempt < 20; attempt += 1) {
      const failed = await request(app.getHttpServer())
        .get(`/api/generation/jobs/${created.body.data.jobId}`)
        .set('Authorization', accountAuthorization(accountA))
        .expect(200);
      if (failed.body.data.status === 'failed') {
        expect(failed.body.data.attemptCount).toBe(1);
        expect(failed.body.data.maxAttempts).toBe(2);
        expect(failed.body.data.errorCode).toBe('provider_failed');
        expect(failed.body.data.errorMessage).toBe('provider blocks contain invalid entries');
        expect(failed.body.data.retryable).toBe(false);
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }

    throw new Error('generation job with malformed block entries did not fail in time');
  });

  it('rejects provider results missing required diary fields on the generation job', async () => {
    process.env.AI_PROVIDER = 'openai-compatible';
    process.env.AI_PROVIDER_BASE_URL = 'https://api.openai.com/v1';
    process.env.AI_PROVIDER_MODEL = 'gpt-test';
    process.env.AI_PROVIDER_API_KEY = 'test-key';
    process.env.AI_PROVIDER_MAX_ATTEMPTS = '2';
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        choices: [
          {
            message: {
              content: JSON.stringify({
                summary: '返回了摘要，但缺少必需的标题字段。',
                location: '台南',
                date: '2026.10.13',
                companionName: '自己',
                coverPhotoId: 'photo-8',
                posterPhotoIds: ['photo-8'],
                blocks: [{
                  id: 'provider-block-valid',
                  type: 'text',
                  content: '有效正文不能替代缺失的日记字段。',
                  photoIds: ['photo-8'],
                }],
              }),
            },
          },
        ],
      }),
    }) as unknown as typeof fetch;

    await request(app.getHttpServer())
      .post('/api/drafts')
      .set('Authorization', accountAuthorization(accountA))
      .send({
        id: 'draft-provider-missing-title',
        type: 'travel',
        characterId: 'character-blue',
        selectedPhotoIds: ['photo-8', 'photo-9', 'photo-10'],
        privacy: 'private',
        version: 1,
      })
      .expect(201);

    const created = await postGenerationJob({
      draftId: 'draft-provider-missing-title',
      draftVersion: 1,
      idempotencyKey: 'draft-provider-missing-title-round-1',
    }, accountA);

    for (let attempt = 0; attempt < 20; attempt += 1) {
      const failed = await request(app.getHttpServer())
        .get(`/api/generation/jobs/${created.body.data.jobId}`)
        .set('Authorization', accountAuthorization(accountA))
        .expect(200);
      if (failed.body.data.status === 'failed') {
        expect(failed.body.data.attemptCount).toBe(1);
        expect(failed.body.data.maxAttempts).toBe(2);
        expect(failed.body.data.errorCode).toBe('provider_failed');
        expect(failed.body.data.errorMessage).toBe('provider result is missing title');
        expect(failed.body.data.retryable).toBe(false);
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }

    throw new Error('generation job with missing required provider title did not fail in time');
  });

  it('rejects empty generated block content on the generation job', async () => {
    process.env.AI_PROVIDER = 'openai-compatible';
    process.env.AI_PROVIDER_BASE_URL = 'https://api.openai.com/v1';
    process.env.AI_PROVIDER_MODEL = 'gpt-test';
    process.env.AI_PROVIDER_API_KEY = 'test-key';
    process.env.AI_PROVIDER_MAX_ATTEMPTS = '2';
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        choices: [
          {
            message: {
              content: JSON.stringify({
                title: '正文缺失的结果',
                summary: '标题等字段齐全，但正文只有空白。',
                location: '台南',
                date: '2026.10.13',
                companionName: '自己',
                coverPhotoId: 'photo-8',
                posterPhotoIds: ['photo-8'],
                blocks: [{
                  id: 'provider-block-empty-content',
                  type: 'text',
                  content: '   ',
                  photoIds: ['photo-8'],
                }],
              }),
            },
          },
        ],
      }),
    }) as unknown as typeof fetch;

    await request(app.getHttpServer())
      .post('/api/drafts')
      .set('Authorization', accountAuthorization(accountA))
      .send({
        id: 'draft-provider-empty-block-content',
        type: 'travel',
        characterId: 'character-blue',
        selectedPhotoIds: ['photo-8', 'photo-9', 'photo-10'],
        privacy: 'private',
        version: 1,
      })
      .expect(201);

    const created = await postGenerationJob({
      draftId: 'draft-provider-empty-block-content',
      draftVersion: 1,
      idempotencyKey: 'draft-provider-empty-block-content-round-1',
    }, accountA);

    for (let attempt = 0; attempt < 20; attempt += 1) {
      const failed = await request(app.getHttpServer())
        .get(`/api/generation/jobs/${created.body.data.jobId}`)
        .set('Authorization', accountAuthorization(accountA))
        .expect(200);
      if (failed.body.data.status === 'failed') {
        expect(failed.body.data.attemptCount).toBe(1);
        expect(failed.body.data.maxAttempts).toBe(2);
        expect(failed.body.data.errorCode).toBe('provider_failed');
        expect(failed.body.data.errorMessage).toBe('text block content is missing');
        expect(failed.body.data.retryable).toBe(false);
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }

    throw new Error('generation job with empty block content did not fail in time');
  });

  it('records retryable timeout details on the generation job when the provider aborts', async () => {
    process.env.AI_PROVIDER = 'openai-compatible';
    process.env.AI_PROVIDER_BASE_URL = 'https://api.openai.com/v1';
    process.env.AI_PROVIDER_MODEL = 'gpt-test';
    process.env.AI_PROVIDER_API_KEY = 'test-key';
    process.env.AI_PROVIDER_MAX_ATTEMPTS = '1';
    process.env.AI_PROVIDER_TIMEOUT_MS = '1';
    global.fetch = jest.fn().mockRejectedValue(Object.assign(new Error('aborted'), { name: 'AbortError' })) as unknown as typeof fetch;

    await request(app.getHttpServer())
      .post('/api/drafts')
      .set('Authorization', accountAuthorization(accountA))
      .send({
        id: 'draft-provider-timeout-failed',
        type: 'travel',
        characterId: 'character-blue',
        selectedPhotoIds: ['photo-1', 'photo-2', 'photo-3'],
        privacy: 'private',
        version: 1,
      })
      .expect(201);

    const created = await postGenerationJob({
      draftId: 'draft-provider-timeout-failed',
      draftVersion: 1,
      idempotencyKey: 'draft-provider-timeout-failed-round-1',
    }, accountA);

    for (let attempt = 0; attempt < 20; attempt += 1) {
      const failed = await request(app.getHttpServer())
        .get(`/api/generation/jobs/${created.body.data.jobId}`)
        .set('Authorization', accountAuthorization(accountA))
        .expect(200);
      if (failed.body.data.status === 'failed') {
        expect(failed.body.data.attemptCount).toBe(1);
        expect(failed.body.data.maxAttempts).toBe(1);
        expect(failed.body.data.errorCode).toBe('timeout');
        expect(failed.body.data.errorMessage).toBe('AI provider request timed out after 1ms');
        expect(failed.body.data.retryable).toBe(true);
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }

    throw new Error('generation job with provider timeout did not fail in time');
  });

  it('records retryable provider network failure details on the generation job when the request cannot connect', async () => {
    process.env.AI_PROVIDER = 'openai-compatible';
    process.env.AI_PROVIDER_BASE_URL = 'https://api.openai.com/v1';
    process.env.AI_PROVIDER_MODEL = 'gpt-test';
    process.env.AI_PROVIDER_API_KEY = 'test-key';
    process.env.AI_PROVIDER_MAX_ATTEMPTS = '1';
    global.fetch = jest.fn().mockRejectedValue(
      Object.assign(new TypeError('fetch failed'), {
        cause: { code: 'ECONNREFUSED' },
      }),
    ) as unknown as typeof fetch;

    await request(app.getHttpServer())
      .post('/api/drafts')
      .set('Authorization', accountAuthorization(accountA))
      .send({
        id: 'draft-provider-network-failed',
        type: 'travel',
        characterId: 'character-blue',
        selectedPhotoIds: ['photo-1', 'photo-2', 'photo-3'],
        privacy: 'private',
        version: 1,
      })
      .expect(201);

    const created = await postGenerationJob({
      draftId: 'draft-provider-network-failed',
      draftVersion: 1,
      idempotencyKey: 'draft-provider-network-failed-round-1',
    }, accountA);

    for (let attempt = 0; attempt < 20; attempt += 1) {
      const failed = await request(app.getHttpServer())
        .get(`/api/generation/jobs/${created.body.data.jobId}`)
        .set('Authorization', accountAuthorization(accountA))
        .expect(200);
      if (failed.body.data.status === 'failed') {
        expect(failed.body.data.attemptCount).toBe(1);
        expect(failed.body.data.maxAttempts).toBe(1);
        expect(failed.body.data.errorCode).toBe('provider_failed');
        expect(failed.body.data.errorMessage).toBe('AI provider network request failed (ECONNREFUSED)');
        expect(failed.body.data.retryable).toBe(true);
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }

    throw new Error('generation job with provider network failure did not fail in time');
  });

  it('records non-retryable provider failure details on the generation job', async () => {
    process.env.AI_PROVIDER = 'openai-compatible';
    process.env.AI_PROVIDER_BASE_URL = 'https://api.openai.com/v1';
    process.env.AI_PROVIDER_MODEL = 'gpt-test';
    process.env.AI_PROVIDER_API_KEY = 'test-key';
    process.env.AI_PROVIDER_MAX_ATTEMPTS = '2';
    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 400,
    }) as unknown as typeof fetch;

    await request(app.getHttpServer())
      .post('/api/drafts')
      .set('Authorization', accountAuthorization(accountA))
      .send({
        id: 'draft-provider-failed',
        type: 'travel',
        characterId: 'character-blue',
        selectedPhotoIds: ['photo-1', 'photo-2', 'photo-3'],
        privacy: 'private',
        version: 1,
      })
      .expect(201);

    const created = await postGenerationJob({
      draftId: 'draft-provider-failed',
      draftVersion: 1,
      idempotencyKey: 'draft-provider-failed-round-1',
    }, accountA);

    for (let attempt = 0; attempt < 20; attempt += 1) {
      const failed = await request(app.getHttpServer())
        .get(`/api/generation/jobs/${created.body.data.jobId}`)
        .set('Authorization', accountAuthorization(accountA))
        .expect(200);
      if (failed.body.data.status === 'failed') {
        expect(failed.body.data.attemptCount).toBe(1);
        expect(failed.body.data.maxAttempts).toBe(2);
        expect(failed.body.data.errorCode).toBe('provider_failed');
        expect(failed.body.data.errorMessage).toBe('AI provider request failed with status 400');
        expect(failed.body.data.retryable).toBe(false);
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }

    throw new Error('generation job did not fail in time');
  });

  it('rejects generation job creation when draft is missing', async () => {
    const missingDraft = await postGenerationJob({
      draftId: 'draft-missing',
      draftVersion: 1,
      idempotencyKey: 'draft-missing-round-1',
    }, accountA, undefined, 404);
    expect(missingDraft.body.error.code).toBe('not_found');
    expect(missingDraft.body.error.message).toBe('draft not found');
    expect(missingDraft.body.error.retryable).toBe(false);
  });

  it('restores persisted generation jobs after app reinitialization', async () => {
    await request(app.getHttpServer())
      .post('/api/drafts')
      .set('Authorization', accountAuthorization(accountA))
      .send({
        id: 'draft-restart-1',
        type: 'travel',
        characterId: 'character-green',
        selectedPhotoIds: ['photo-4', 'photo-5', 'photo-6'],
        privacy: 'private',
        version: 3,
      })
      .expect(201);

    const created = await postGenerationJob({
      draftId: 'draft-restart-1',
      draftVersion: 3,
      idempotencyKey: 'draft-restart-1-round-3',
    }, accountA);

    const restartedModuleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    const restartedApp = restartedModuleRef.createNestApplication({ bodyParser: false });
    configureApiBodyParser(restartedApp);
    restartedApp.setGlobalPrefix('api');
    await restartedApp.init();

    try {
      const completed = await waitForGenerationCompletion(restartedApp.getHttpServer(), created.body.data.jobId, accountA);
      expect(completed.body.data.jobId).toBe(created.body.data.jobId);
      expect(completed.body.data.status).toBe('succeeded');
      expect(completed.body.data.stage).toBe('completed');
      expect(completed.body.data.result.coverPhotoId).toBe('photo-4');
      expect(completed.body.data.result.blocks.length).toBeGreaterThan(0);

      await postGenerationJob({
        draftId: 'draft-restart-1',
        draftVersion: 3,
        idempotencyKey: 'draft-restart-1-round-3',
      }, accountA, restartedApp.getHttpServer());
    } finally {
      await restartedApp.close();
    }
  });

  it('supports generation job cancellation and aborts the active provider request', async () => {
    process.env.AI_PROVIDER = 'openai-compatible';
    process.env.AI_PROVIDER_BASE_URL = 'https://api.openai.com/v1';
    process.env.AI_PROVIDER_MODEL = 'gpt-test';
    process.env.AI_PROVIDER_API_KEY = 'test-key';
    process.env.AI_PROVIDER_TIMEOUT_MS = '10000';
    let markProviderStarted!: () => void;
    let providerSignal: AbortSignal | undefined;
    const providerStarted = new Promise<void>(resolve => {
      markProviderStarted = resolve;
    });
    global.fetch = jest.fn((_url: unknown, init?: { signal?: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        providerSignal = init?.signal;
        providerSignal?.addEventListener('abort', () => {
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        }, { once: true });
        markProviderStarted();
      })) as unknown as typeof fetch;

    await request(app.getHttpServer())
      .post('/api/drafts')
      .set('Authorization', accountAuthorization(accountA))
      .send({
        id: 'draft-remote-2',
        type: 'travel',
        characterId: 'character-blue',
        selectedPhotoIds: ['photo-1', 'photo-2', 'photo-3'],
        privacy: 'private',
        version: 1,
      })
      .expect(201);

    const created = await postGenerationJob({
      draftId: 'draft-remote-2',
      draftVersion: 1,
      idempotencyKey: 'draft-remote-2-round-1',
    }, accountA);

    await providerStarted;
    await request(app.getHttpServer())
      .post(`/api/generation/jobs/${created.body.data.jobId}/cancel`)
      .set('Authorization', accountAuthorization(accountA))
      .expect(201)
      .expect(({ body }) => {
        expect(body.data.status).toBe('cancelled');
        expect(body.data.stage).toBe('cancelled');
      });
    expect(providerSignal?.aborted).toBe(true);

    await request(app.getHttpServer())
      .get(`/api/generation/jobs/${created.body.data.jobId}`)
      .set('Authorization', accountAuthorization(accountA))
      .expect(200)
      .expect(({ body }) => {
        expect(body.data.status).toBe('cancelled');
      });
  });

  it('returns structured not_found error when generation job is missing', async () => {
    await request(app.getHttpServer())
      .get('/api/generation/jobs/job-missing')
      .set('Authorization', accountAuthorization(accountA))
      .expect(404)
      .expect(({ body }) => {
        expect(body.error.code).toBe('not_found');
        expect(body.error.message).toBe('generation job not found');
        expect(body.error.retryable).toBe(false);
      });

    await request(app.getHttpServer())
      .post('/api/generation/jobs/job-missing/cancel')
      .set('Authorization', accountAuthorization(accountA))
      .expect(404)
      .expect(({ body }) => {
        expect(body.error.code).toBe('not_found');
        expect(body.error.message).toBe('generation job not found');
        expect(body.error.retryable).toBe(false);
      });
  });

  it('isolates private drafts, diaries and generation jobs by account', async () => {
    const draft = await request(app.getHttpServer())
      .post('/api/drafts')
      .set('Authorization', accountAuthorization(accountA))
      .send({
        id: 'draft-owned-by-a',
        type: 'travel',
        characterId: 'character-blue',
        selectedPhotoIds: ['photo-1', 'photo-2', 'photo-3'],
        privacy: 'private',
        version: 1,
      })
      .expect(201);

    await request(app.getHttpServer())
      .get(`/api/drafts/${draft.body.data.id}`)
      .set('Authorization', accountAuthorization(accountB))
      .expect(403)
      .expect(({ body }) => {
        expect(body.error.code).toBe('permission_denied');
      });

    const generation = await postGenerationJob({
      draftId: draft.body.data.id,
      draftVersion: 1,
      idempotencyKey: 'shared-round-1',
    }, accountA);

    await request(app.getHttpServer())
      .get(`/api/generation/jobs/${generation.body.data.jobId}`)
      .set('Authorization', accountAuthorization(accountB))
      .expect(403)
      .expect(({ body }) => {
        expect(body.error.code).toBe('permission_denied');
      });

    const saved = await request(app.getHttpServer())
      .post('/api/diaries/save')
      .set('Authorization', accountAuthorization(accountA))
      .send({
        draftId: draft.body.data.id,
        idempotencyKey: 'account-a-save-1',
        title: '仅设备 A 可见',
        summary: '设备归属隔离',
        location: '台南',
        date: '2026-10-13',
        privacy: 'private',
        photoIds: ['photo-1', 'photo-2', 'photo-3'],
        contentSnapshot: createDiaryContentSnapshot('仅设备 A 可见', ['photo-1', 'photo-2', 'photo-3']),
        version: 1,
      })
      .expect(201);

    await request(app.getHttpServer())
      .get(`/api/diaries/${saved.body.data.diaryId}`)
      .set('Authorization', accountAuthorization(accountB))
      .expect(403)
      .expect(({ body }) => {
        expect(body.error.code).toBe('permission_denied');
      });

    await request(app.getHttpServer())
      .post('/api/diaries/save')
      .set('Authorization', accountAuthorization(accountB))
      .send({
        id: saved.body.data.diaryId,
        draftId: 'draft-b-edit',
        sourceDiaryId: saved.body.data.diaryId,
        sourceDiaryVersion: 1,
        idempotencyKey: 'account-b-illegal-edit',
        title: '不应成功',
        summary: '不应成功',
        location: '高雄',
        date: '2026-10-14',
        privacy: 'private',
        photoIds: ['photo-1', 'photo-2', 'photo-3'],
        contentSnapshot: createDiaryContentSnapshot('不应成功', ['photo-1', 'photo-2', 'photo-3']),
        version: 2,
      })
      .expect(403)
      .expect(({ body }) => {
        expect(body.error.code).toBe('permission_denied');
      });

    await request(app.getHttpServer())
      .get('/api/memories')
      .set('Authorization', accountAuthorization(accountB))
      .expect(200)
      .expect(({ body }) => {
        expect(body.data.total).toBe(0);
      });
  });

  it('scopes identical save idempotency keys to the current account', async () => {
    const draftA = await request(app.getHttpServer())
      .post('/api/drafts')
      .set('Authorization', accountAuthorization(accountA))
      .send({
        id: 'draft-account-a-same-key',
        type: 'travel',
        characterId: 'character-blue',
        selectedPhotoIds: ['photo-1', 'photo-2', 'photo-3'],
        privacy: 'private',
        version: 1,
      })
      .expect(201);

    const draftB = await request(app.getHttpServer())
      .post('/api/drafts')
      .set('Authorization', accountAuthorization(accountB))
      .send({
        id: 'draft-account-b-same-key',
        type: 'travel',
        characterId: 'character-green',
        selectedPhotoIds: ['photo-4', 'photo-5', 'photo-6'],
        privacy: 'private',
        version: 1,
      })
      .expect(201);

    const requestBodyA = {
      draftId: draftA.body.data.id,
      idempotencyKey: 'shared-save-key',
      title: '设备 A 的日记',
      summary: '同键不同设备',
      location: '台南',
      date: '2026-10-11',
      privacy: 'private',
      photoIds: ['photo-1', 'photo-2', 'photo-3'],
      contentSnapshot: createDiaryContentSnapshot('设备 A 的日记', ['photo-1', 'photo-2', 'photo-3']),
      version: 1,
    };

    const requestBodyB = {
      draftId: draftB.body.data.id,
      idempotencyKey: 'shared-save-key',
      title: '设备 B 的日记',
      summary: '同键不同设备',
      location: '高雄',
      date: '2026-10-12',
      privacy: 'private',
      photoIds: ['photo-4', 'photo-5', 'photo-6'],
      contentSnapshot: createDiaryContentSnapshot('设备 B 的日记', ['photo-4', 'photo-5', 'photo-6']),
      version: 1,
    };

    const savedA = await request(app.getHttpServer())
      .post('/api/diaries/save')
      .set('Authorization', accountAuthorization(accountA))
      .send(requestBodyA)
      .expect(201);

    const savedB = await request(app.getHttpServer())
      .post('/api/diaries/save')
      .set('Authorization', accountAuthorization(accountB))
      .send(requestBodyB)
      .expect(201);

    expect(savedA.body.data.diaryId).not.toBe(savedB.body.data.diaryId);

    await request(app.getHttpServer())
      .get('/api/memories')
      .set('Authorization', accountAuthorization(accountA))
      .expect(200)
      .expect(({ body }) => {
        expect(body.data.total).toBe(1);
        expect(body.data.items[0].title).toBe('设备 A 的日记');
      });

    await request(app.getHttpServer())
      .get('/api/memories')
      .set('Authorization', accountAuthorization(accountB))
      .expect(200)
      .expect(({ body }) => {
        expect(body.data.total).toBe(1);
        expect(body.data.items[0].title).toBe('设备 B 的日记');
      });

    await request(app.getHttpServer())
      .get('/api/diaries/save-results/shared-save-key')
      .set('Authorization', accountAuthorization(accountA))
      .expect(200)
      .expect(({ body }) => {
        expect(body.data.diaryId).toBe(savedA.body.data.diaryId);
      });

    await request(app.getHttpServer())
      .get('/api/diaries/save-results/shared-save-key')
      .set('Authorization', accountAuthorization(accountB))
      .expect(200)
      .expect(({ body }) => {
        expect(body.data.diaryId).toBe(savedB.body.data.diaryId);
      });
  });
});
