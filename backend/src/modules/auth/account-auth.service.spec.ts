import * as argon2 from 'argon2';
import { PrismaService } from '../../common/prisma.service';
import { AccountAuthService } from './account-auth.service';
import * as captchaImage from './captcha-image';

jest.mock('argon2', () => ({
  argon2id: 2,
  hash: jest.fn(async (password: string) => `argon2id-hash:${password}`),
  verify: jest.fn(async () => true),
}));

describe('AccountAuthService', () => {
  const previousSecret = process.env.ACCOUNT_AUTH_JWT_SECRET;
  let captchaRow: { id: string; purpose: string; targetX: number; consumedAt?: Date };
  let tx: Record<string, any>;
  let prisma: Record<string, any>;
  let assets: { deleteAccountAssets: jest.Mock };
  let generationPhotos: { clearOwner: jest.Mock };
  let emailMailer: { sendCode: jest.Mock; sendResetPassword: jest.Mock };
  let emailChallengeRow: Record<string, any> | undefined;
  let emailChallengeModel: Record<string, jest.Mock>;
  let service: AccountAuthService;

  beforeAll(() => {
    process.env.ACCOUNT_AUTH_JWT_SECRET = 'account-service-test-secret-with-32-bytes';
  });

  afterAll(() => {
    if (previousSecret === undefined) delete process.env.ACCOUNT_AUTH_JWT_SECRET;
    else process.env.ACCOUNT_AUTH_JWT_SECRET = previousSecret;
  });

  beforeEach(() => {
    const cooldowns = new Map<string, Date>();
    captchaRow = { id: '', purpose: 'register', targetX: 220 };
    emailChallengeRow = undefined;
    emailMailer = {
      sendCode: jest.fn().mockResolvedValue(undefined),
      sendResetPassword: jest.fn().mockResolvedValue(undefined),
    };
    emailChallengeModel = {
      findFirst: jest.fn(async ({ where }) => {
        if (!emailChallengeRow
          || emailChallengeRow.id !== where.id
          || emailChallengeRow.email !== where.email
          || emailChallengeRow.purpose !== where.purpose
          || emailChallengeRow.ownerUserId !== where.ownerUserId
          || emailChallengeRow.consumedAt
          || emailChallengeRow.expiresAt <= where.expiresAt.gt
          || emailChallengeRow.attemptCount >= where.attemptCount.lt) return null;
        return { codeHash: emailChallengeRow.codeHash };
      }),
      updateMany: jest.fn(async ({ where, data }) => {
        if (!emailChallengeRow || emailChallengeRow.id !== where.id || emailChallengeRow.consumedAt) {
          return { count: 0 };
        }
        if (data.consumedAt) emailChallengeRow.consumedAt = data.consumedAt;
        if (data.attemptCount?.increment) emailChallengeRow.attemptCount += data.attemptCount.increment;
        return { count: 1 };
      }),
      deleteMany: jest.fn(async ({ where }) => {
        if (emailChallengeRow?.id === where.id) emailChallengeRow = undefined;
        return { count: 1 };
      }),
    };
    tx = {
      captchaChallenge: {
        findFirst: jest.fn(async ({ where }) =>
          captchaRow.id === where.id && captchaRow.purpose === where.purpose && !captchaRow.consumedAt
            ? { targetX: captchaRow.targetX }
            : null),
        updateMany: jest.fn(async ({ where, data }) => {
          if (captchaRow.id !== where.id || captchaRow.consumedAt) return { count: 0 };
          captchaRow.consumedAt = data.consumedAt;
          return { count: 1 };
        }),
      },
      userAccount: {
        create: jest.fn(async ({ data }) => data),
        update: jest.fn(async ({ data }) => data),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      accountSession: {
        findUnique: jest.fn().mockResolvedValue({
          userId: 'user-1', expiresAt: new Date(Date.now() + 60_000), revokedAt: null,
        }),
        deleteMany: jest.fn(),
        create: jest.fn(async ({ data }) => data),
      },
      emailVerificationChallenge: emailChallengeModel,
    };
    prisma = {
      authRateLimit: {
        upsert: jest.fn().mockResolvedValue({ count: 1 }),
        update: jest.fn().mockResolvedValue({ count: 2 }),
        updateMany: jest.fn(async ({ where, data }) => {
          const expires = cooldowns.get(where.id);
          if (!expires || (where.expiresAt instanceof Date
            ? expires.getTime() !== where.expiresAt.getTime()
            : expires > where.expiresAt.lte)) return { count: 0 };
          cooldowns.set(where.id, data.expiresAt);
          return { count: 1 };
        }),
        create: jest.fn(async ({ data }) => {
          if (cooldowns.has(data.id)) throw { code: 'P2002' };
          cooldowns.set(data.id, data.expiresAt);
          return data;
        }),
        findUnique: jest.fn(async ({ where }) => {
          const expiresAt = cooldowns.get(where.id);
          return expiresAt ? { expiresAt } : null;
        }),
        deleteMany: jest.fn(async ({ where }) => {
          if (cooldowns.get(where.id)?.getTime() === where.expiresAt.getTime()) cooldowns.delete(where.id);
          return { count: 1 };
        }),
      },
      captchaChallenge: {
        create: jest.fn(async ({ data }) => {
          captchaRow = { id: data.id, purpose: data.purpose, targetX: data.targetX };
          return data;
        }),
        deleteMany: jest.fn(),
      },
      emailVerificationChallenge: {
        findUnique: jest.fn(async ({ where }) => {
          const row = emailChallengeRow;
          if (!row) return null;
          return row.email === where.email_purpose.email
            && row.purpose === where.email_purpose.purpose
            ? { createdAt: row.createdAt }
            : null;
        }),
        upsert: jest.fn(async ({ create, update }) => {
          emailChallengeRow = emailChallengeRow?.email === create.email
            && emailChallengeRow?.purpose === create.purpose
            ? { ...emailChallengeRow, ...update }
            : { attemptCount: 0, createdAt: new Date(), ...create };
          return emailChallengeRow;
        }),
        deleteMany: emailChallengeModel.deleteMany,
      },
      userAccount: { findUnique: jest.fn().mockResolvedValue(null) },
      $transaction: jest.fn(async callback => callback(tx)),
    };
    assets = { deleteAccountAssets: jest.fn().mockResolvedValue(undefined) };
    generationPhotos = { clearOwner: jest.fn().mockResolvedValue(undefined) };
    service = new AccountAuthService(
      prisma as unknown as PrismaService,
      assets as never,
      generationPhotos as never,
      emailMailer as never,
    );
  });

  test('verifies an email after the puzzle and creates an account with a password hash', async () => {
    const challenge = await service.createCaptcha('register', '127.0.0.1');
    const emailChallenge = await service.requestRegistrationEmailCode({
      email: 'Travel.User@Example.com',
      captcha: { challengeId: challenge.data.challengeId, x: captchaRow.targetX },
    }, '127.0.0.1');
    const code = emailMailer.sendCode.mock.calls[0][1] as string;
    const result = await service.register({
      username: 'Travel_User',
      email: 'travel.user@example.com',
      password: 'secret-pass-123',
      emailChallengeId: emailChallenge.data.challengeId,
      emailCode: code,
    }, '127.0.0.1');

    expect(challenge.data.background).toMatch(/^data:image\/png;base64,/);
    expect(challenge.data.piece).toMatch(/^data:image\/png;base64,/);
    expect(emailChallenge.data).not.toHaveProperty('code');
    expect(emailMailer.sendCode).toHaveBeenCalledWith('travel.user@example.com', code, 'register');
    expect(result.data.user.username).toBe('travel_user');
    expect(tx.userAccount.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        username: 'travel_user',
        email: 'travel.user@example.com',
        emailVerifiedAt: expect.any(Date),
        passwordHash: expect.any(String),
      }),
    });
    const createInput = tx.userAccount.create.mock.calls[0][0].data;
    expect(createInput.passwordHash).not.toBe('secret-pass-123');
    expect(tx.accountSession.create).toHaveBeenCalledTimes(1);
  });

  test('increments an existing rate limit after a concurrent initial insert conflict', async () => {
    prisma.authRateLimit.upsert.mockRejectedValueOnce({ code: 'P2002' });
    await service.createCaptcha('register', '127.0.0.1');
    expect(prisma.authRateLimit.update).toHaveBeenCalledWith({
      where: { id: expect.any(String) },
      data: { count: { increment: 1 } },
      select: { count: true },
    });
  });

  test.each(['register', 'reset', 'delete', 'change'] as const)(
    'enforces a rolling 60-second cooldown for %s across minute boundaries',
    async purpose => {
      jest.useFakeTimers().setSystemTime(new Date('2026-11-27T12:00:59.500Z'));
      try {
        const reserve = (service as unknown as {
          reserveEmailCodeCooldown: (email: string, purpose: string) => Promise<unknown>;
        }).reserveEmailCodeCooldown.bind(service);
        await reserve('user@example.com', purpose);
        jest.setSystemTime(new Date('2026-11-27T12:01:00.500Z'));
        await expect(reserve('user@example.com', purpose)).rejects.toMatchObject({
          response: { error: { code: 'email_code_cooldown', retryAfterSeconds: 59 } },
        });
        jest.setSystemTime(new Date('2026-11-27T12:01:58.500Z'));
        await expect(reserve('user@example.com', purpose)).rejects.toMatchObject({
          response: { error: { retryAfterSeconds: 1 } },
        });
        jest.setSystemTime(new Date('2026-11-27T12:01:59.500Z'));
        await expect(reserve('user@example.com', purpose)).resolves.toBeDefined();
      } finally {
        jest.useRealTimers();
      }
    },
  );

  test('allows only one concurrent cooldown reservation', async () => {
    const reserve = (service as unknown as {
      reserveEmailCodeCooldown: (email: string, purpose: string) => Promise<unknown>;
    }).reserveEmailCodeCooldown.bind(service);
    const results = await Promise.allSettled([
      reserve('user@example.com', 'register'),
      reserve('user@example.com', 'register'),
    ]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter(result => result.status === 'rejected')).toHaveLength(1);
  });

  test('starts the full cooldown after a slow email delivery completes', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-11-27T12:00:00Z'));
    try {
      prisma.userAccount.findUnique.mockResolvedValue({
        id: 'user-1', email: 'user@example.com', emailVerifiedAt: new Date(), passwordHash: 'old-hash',
      });
      emailMailer.sendCode.mockImplementationOnce(async () => {
        jest.setSystemTime(new Date('2026-11-27T12:00:15Z'));
      });
      await service.requestPasswordChangeEmailCode('user-1', 'old-password', '127.0.0.1');
      const reserve = (service as unknown as {
        reserveEmailCodeCooldown: (email: string, purpose: string) => Promise<unknown>;
      }).reserveEmailCodeCooldown.bind(service);
      jest.setSystemTime(new Date('2026-11-27T12:00:25Z'));
      await expect(reserve('user@example.com', 'change')).rejects.toMatchObject({
        response: { error: { code: 'email_code_cooldown', retryAfterSeconds: 50 } },
      });
      jest.setSystemTime(new Date('2026-11-27T12:01:14Z'));
      await expect(reserve('user@example.com', 'change')).rejects.toMatchObject({
        response: { error: { code: 'email_code_cooldown', retryAfterSeconds: 1 } },
      });
      jest.setSystemTime(new Date('2026-11-27T12:01:15Z'));
      await expect(reserve('user@example.com', 'change')).resolves.toBeDefined();
    } finally {
      jest.useRealTimers();
    }
  });

  test('applies cooldown to generic password reset responses', async () => {
    prisma.userAccount.findUnique.mockResolvedValue(null);
    const send = async () => {
      const captcha = await service.createCaptcha('reset', '127.0.0.1');
      const input = {
        email: 'user@example.com', captcha: { challengeId: captcha.data.challengeId, x: captchaRow.targetX },
      };
      return service.requestPasswordResetEmailCode(input, '127.0.0.1');
    };
    await expect(send()).resolves.toMatchObject({ ok: true });
    await expect(send()).rejects.toMatchObject({ response: { error: { code: 'email_code_cooldown' } } });
    expect(emailMailer.sendCode).not.toHaveBeenCalled();
  });

  test('consumes an incorrect puzzle answer and rejects replay', async () => {
    const challenge = await service.createCaptcha('register', '127.0.0.1');
    const input = {
      username: 'travel_user',
      email: 'travel@example.com',
      captcha: { challengeId: challenge.data.challengeId, x: captchaRow.targetX + 30 },
    };

    await expect(service.requestRegistrationEmailCode(input, '127.0.0.1')).rejects.toMatchObject({
      response: { error: { code: 'captcha_failed' } },
    });
    await expect(service.requestRegistrationEmailCode({
      ...input,
      captcha: { ...input.captcha, x: captchaRow.targetX },
    }, '127.0.0.1'))
      .rejects.toMatchObject({ response: { error: { code: 'captcha_failed' } } });
    expect(tx.userAccount.create).not.toHaveBeenCalled();
  });

  test.each([[160, 180], [180, 160]])('rejects overlapping decoy %i -> %i and consumes the challenge', async (targetX, decoyX) => {
    const positions = jest.spyOn(captchaImage, 'chooseCaptchaPositions').mockReturnValue({
      left: 160, right: 180, targetX, targetY: 50,
    });
    try {
      const challenge = await service.createCaptcha('register', '127.0.0.1');
      expect(challenge.data).not.toHaveProperty('targetX');
      await expect(service.requestRegistrationEmailCode({
        email: 'travel@example.com',
        captcha: { challengeId: challenge.data.challengeId, x: decoyX },
      }, '127.0.0.1')).rejects.toMatchObject({ response: { error: { code: 'captcha_failed' } } });
      expect(captchaRow.consumedAt).toBeDefined();
    } finally {
      positions.mockRestore();
    }
  });

  test('rejects an incorrect email code after five attempts without creating an account', async () => {
    const captcha = await service.createCaptcha('register', '127.0.0.1');
    const challenge = await service.requestRegistrationEmailCode({
      email: 'travel@example.com',
      captcha: { challengeId: captcha.data.challengeId, x: captchaRow.targetX },
    }, '127.0.0.1');
    const validCode = emailMailer.sendCode.mock.calls[0][1] as string;
    const incorrectCode = validCode === '000000' ? '000001' : '000000';
    const input = {
      username: 'travel_user',
      email: 'travel@example.com',
      password: 'secret-pass-123',
      emailChallengeId: challenge.data.challengeId,
      emailCode: incorrectCode,
    };

    for (let attempt = 0; attempt < 5; attempt += 1) {
      await expect(service.register(input, '127.0.0.1')).rejects.toMatchObject({
        response: { error: { code: 'email_verification_failed' } },
      });
    }
    await expect(service.register(input, '127.0.0.1')).rejects.toMatchObject({
      response: { error: { code: 'email_verification_failed' } },
    });

    expect(emailChallengeRow?.attemptCount).toBe(5);
    expect(tx.userAccount.create).not.toHaveBeenCalled();
  });

  test('does not issue a registration code for an already registered normalized email', async () => {
    prisma.userAccount.findUnique.mockResolvedValue({ id: 'existing-user' });
    const captcha = await service.createCaptcha('register', '127.0.0.1');
    await expect(service.requestRegistrationEmailCode({
      email: '  USER@EXAMPLE.COM  ',
      captcha: { challengeId: captcha.data.challengeId, x: captchaRow.targetX },
    }, '127.0.0.1')).rejects.toMatchObject({
      status: 409,
      response: { error: { code: 'email_already_registered', message: '该邮箱已注册，请直接登录或找回密码。' } },
    });
    expect(prisma.userAccount.findUnique).toHaveBeenCalledWith({
      where: { email: 'user@example.com' }, select: { id: true },
    });
    expect(emailMailer.sendCode).not.toHaveBeenCalled();
    expect(prisma.authRateLimit.create).not.toHaveBeenCalled();
  });

  test('rejects an email unique constraint conflict during registration', async () => {
    const captcha = await service.createCaptcha('register', '127.0.0.1');
    const challenge = await service.requestRegistrationEmailCode({
      email: 'user@example.com', captcha: { challengeId: captcha.data.challengeId, x: captchaRow.targetX },
    }, '127.0.0.1');
    tx.userAccount.create.mockRejectedValueOnce({ code: 'P2002' });
    await expect(service.register({
      username: 'travel_user', email: 'user@example.com', password: 'secret-pass-123',
      emailChallengeId: challenge.data.challengeId, emailCode: emailMailer.sendCode.mock.calls[0][1],
    }, '127.0.0.1')).rejects.toMatchObject({ response: { error: { code: 'account_unavailable' } } });
    expect(tx.accountSession.create).not.toHaveBeenCalled();
  });

  test('resets a verified account, emails a random password and revokes sessions', async () => {
    prisma.userAccount.findUnique.mockResolvedValue({
      id: 'user-1', username: 'travel_user', emailVerifiedAt: new Date(),
    });
    const captcha = await service.createCaptcha('reset', '127.0.0.1');
    const challenge = await service.requestPasswordResetEmailCode({
      email: ' USER@EXAMPLE.COM ', captcha: { challengeId: captcha.data.challengeId, x: captchaRow.targetX },
    }, '127.0.0.1');
    const code = emailMailer.sendCode.mock.calls[0][1];
    expect(emailMailer.sendCode).toHaveBeenCalledWith('user@example.com', expect.any(String), 'reset');
    const response = await service.resetPassword({
      email: 'user@example.com', emailChallengeId: challenge.data.challengeId, emailCode: code,
    }, '127.0.0.1');
    const password = emailMailer.sendResetPassword.mock.calls[0][2] as string;
    expect(password).toMatch(/^[ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789]{8}$/);
    expect(emailMailer.sendResetPassword).toHaveBeenCalledWith('user@example.com', 'travel_user', password);
    expect(tx.userAccount.updateMany).toHaveBeenCalledWith({
      where: { id: 'user-1', email: 'user@example.com' },
      data: { passwordHash: `argon2id-hash:${password}` },
    });
    expect(tx.accountSession.deleteMany).toHaveBeenCalledWith({ where: { userId: 'user-1' } });
    expect(response).toEqual({ ok: true });
    await expect(service.resetPassword({
      email: 'user@example.com', emailChallengeId: challenge.data.challengeId, emailCode: code,
    }, '127.0.0.1')).rejects.toMatchObject({ response: { error: { code: 'email_verification_failed' } } });
    expect(emailMailer.sendResetPassword).toHaveBeenCalledTimes(1);
  });

  test('does not disclose whether a reset email exists', async () => {
    const captcha = await service.createCaptcha('reset', '127.0.0.1');
    const result = await service.requestPasswordResetEmailCode({
      email: 'missing@example.com', captcha: { challengeId: captcha.data.challengeId, x: captchaRow.targetX },
    }, '127.0.0.1');
    expect(result).toMatchObject({ ok: true, data: { challengeId: expect.any(String), expiresAt: expect.any(String) } });
    expect(emailMailer.sendCode).not.toHaveBeenCalled();
    await expect(service.resetPassword({
      email: 'missing@example.com', emailChallengeId: result.data.challengeId, emailCode: '123456',
    }, '127.0.0.1')).rejects.toMatchObject({ response: { error: { code: 'email_verification_failed' } } });
  });

  test('does not allow a login puzzle to authorize a password reset', async () => {
    prisma.userAccount.findUnique.mockResolvedValue({ id: 'user-1', emailVerifiedAt: new Date() });
    const captcha = await service.createCaptcha('login', '127.0.0.1');
    await expect(service.requestPasswordResetEmailCode({
      email: 'user@example.com', captcha: { challengeId: captcha.data.challengeId, x: captchaRow.targetX },
    }, '127.0.0.1')).rejects.toMatchObject({ response: { error: { code: 'captcha_failed' } } });
    expect(emailMailer.sendCode).not.toHaveBeenCalled();
  });

  test('does not reset the password for an incorrect email code', async () => {
    prisma.userAccount.findUnique.mockResolvedValue({
      id: 'user-1', username: 'travel_user', emailVerifiedAt: new Date(),
    });
    const captcha = await service.createCaptcha('reset', '127.0.0.1');
    const challenge = await service.requestPasswordResetEmailCode({
      email: 'user@example.com', captcha: { challengeId: captcha.data.challengeId, x: captchaRow.targetX },
    }, '127.0.0.1');
    const correct = emailMailer.sendCode.mock.calls[0][1];
    await expect(service.resetPassword({
      email: 'user@example.com', emailChallengeId: challenge.data.challengeId,
      emailCode: correct === '000000' ? '000001' : '000000',
    }, '127.0.0.1')).rejects.toMatchObject({ response: { error: { code: 'email_verification_failed' } } });
    expect(emailChallengeRow?.attemptCount).toBe(1);
    expect(tx.userAccount.updateMany).not.toHaveBeenCalled();
    expect(emailMailer.sendResetPassword).not.toHaveBeenCalled();
  });

  test('fails the reset transaction when password delivery fails', async () => {
    prisma.userAccount.findUnique.mockResolvedValue({
      id: 'user-1', username: 'travel_user', emailVerifiedAt: new Date(),
    });
    const captcha = await service.createCaptcha('reset', '127.0.0.1');
    const challenge = await service.requestPasswordResetEmailCode({
      email: 'user@example.com', captcha: { challengeId: captcha.data.challengeId, x: captchaRow.targetX },
    }, '127.0.0.1');
    emailMailer.sendResetPassword.mockRejectedValueOnce(new Error('delivery failed'));
    await expect(service.resetPassword({
      email: 'user@example.com', emailChallengeId: challenge.data.challengeId,
      emailCode: emailMailer.sendCode.mock.calls[0][1],
    }, '127.0.0.1')).rejects.toThrow('delivery failed');
    expect(prisma.$transaction).toHaveBeenLastCalledWith(expect.any(Function), { maxWait: 10_000, timeout: 60_000 });
  });

  test('does not create a session if the password changed while login was in progress', async () => {
    captchaRow = { id: 'login-challenge', purpose: 'login', targetX: 210 };
    prisma.userAccount.findUnique.mockResolvedValue({ id: 'user-1', username: 'travel_user', passwordHash: 'old-hash' });
    tx.userAccount.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(service.login({
      username: 'travel_user', password: 'secret-pass-123',
      captcha: { challengeId: captchaRow.id, x: captchaRow.targetX },
    }, '127.0.0.1')).rejects.toMatchObject({ response: { error: { code: 'invalid_credentials' } } });
    expect(tx.accountSession.create).not.toHaveBeenCalled();
  });

  test('rejects an expired registration email code', async () => {
    const captcha = await service.createCaptcha('register', '127.0.0.1');
    const challenge = await service.requestRegistrationEmailCode({
      email: 'travel@example.com',
      captcha: { challengeId: captcha.data.challengeId, x: captchaRow.targetX },
    }, '127.0.0.1');
    const code = emailMailer.sendCode.mock.calls[0][1] as string;
    emailChallengeRow!.expiresAt = new Date(Date.now() - 1);

    await expect(service.register({
      username: 'travel_user',
      email: 'travel@example.com',
      password: 'secret-pass-123',
      emailChallengeId: challenge.data.challengeId,
      emailCode: code,
    }, '127.0.0.1')).rejects.toMatchObject({
      response: { error: { code: 'email_verification_failed' } },
    });
    expect(tx.userAccount.create).not.toHaveBeenCalled();
  });

  test('consumes a registration email code once and rejects replay', async () => {
    const captcha = await service.createCaptcha('register', '127.0.0.1');
    const challenge = await service.requestRegistrationEmailCode({
      email: 'travel@example.com',
      captcha: { challengeId: captcha.data.challengeId, x: captchaRow.targetX },
    }, '127.0.0.1');
    const code = emailMailer.sendCode.mock.calls[0][1] as string;
    const input = {
      username: 'travel_user',
      email: 'travel@example.com',
      password: 'secret-pass-123',
      emailChallengeId: challenge.data.challengeId,
      emailCode: code,
    };

    await service.register(input, '127.0.0.1');
    await expect(service.register(input, '127.0.0.1')).rejects.toMatchObject({
      response: { error: { code: 'email_verification_failed' } },
    });
    expect(tx.userAccount.create).toHaveBeenCalledTimes(1);
    expect(emailChallengeRow?.consumedAt).toEqual(expect.any(Date));
  });

  test('removes the stored challenge when email delivery fails', async () => {
    emailMailer.sendCode.mockRejectedValueOnce(new Error('SMTP credentials rejected'));
    const captcha = await service.createCaptcha('register', '127.0.0.1');

    await expect(service.requestRegistrationEmailCode({
      email: 'travel@example.com',
      captcha: { challengeId: captcha.data.challengeId, x: captchaRow.targetX },
    }, '127.0.0.1')).rejects.toThrow('SMTP credentials rejected');

    expect(emailChallengeRow).toBeUndefined();
    expect(emailChallengeModel.deleteMany).toHaveBeenCalledWith({
      where: { id: expect.any(String) },
    });
  });

  test('requires a valid puzzle before revealing whether a registration email exists', async () => {
    prisma.userAccount.findUnique.mockResolvedValue({ id: 'user-existing' });
    const captcha = await service.createCaptcha('register', '127.0.0.1');
    await expect(service.requestRegistrationEmailCode({
      email: 'existing@example.com',
      captcha: { challengeId: captcha.data.challengeId, x: captchaRow.targetX + 20 },
    }, '127.0.0.1')).rejects.toMatchObject({
      response: { error: { code: 'captcha_failed' } },
    });
    expect(prisma.userAccount.findUnique).not.toHaveBeenCalled();
    expect(emailMailer.sendCode).not.toHaveBeenCalled();
  });

  test('does not send an account deletion code when the password is incorrect', async () => {
    prisma.userAccount = {
      findUnique: jest.fn().mockResolvedValue({
        id: 'user-1',
        email: 'user@example.com',
        emailVerifiedAt: new Date(),
        passwordHash: 'argon-hash',
      }),
    };
    jest.mocked(argon2.verify).mockResolvedValueOnce(false);

    await expect(service.requestAccountDeletionEmailCode(
      'user-1',
      'secret-pass-123',
      '127.0.0.1',
    )).rejects.toMatchObject({
      response: { error: { code: 'invalid_credentials' } },
    });
    expect(emailMailer.sendCode).not.toHaveBeenCalled();
  });

  test('changes a verified account password and keeps the active session', async () => {
    prisma.userAccount.findUnique.mockResolvedValue({
      id: 'user-1', email: 'user@example.com', emailVerifiedAt: new Date(), passwordHash: 'old-hash',
    });
    const challenge = await service.requestPasswordChangeEmailCode('user-1', 'old-password', '127.0.0.1');
    const code = emailMailer.sendCode.mock.calls[0][1];
    expect(emailMailer.sendCode).toHaveBeenCalledWith('user@example.com', expect.any(String), 'change');
    expect(challenge.data.maskedEmail).toBe('u***@example.com');
    const input = {
      currentPassword: 'old-password', newPassword: 'new-password-123', confirmPassword: 'new-password-123',
      emailChallengeId: challenge.data.challengeId, emailCode: code,
    };
    await expect(service.changePassword('user-1', 'session-1', input, '127.0.0.1')).resolves.toEqual({ ok: true });
    expect(tx.userAccount.updateMany).toHaveBeenCalledWith({
      where: { id: 'user-1', email: 'user@example.com', passwordHash: 'old-hash' },
      data: { passwordHash: 'argon2id-hash:new-password-123' },
    });
    expect(tx.accountSession.deleteMany).toHaveBeenCalledWith({
      where: { userId: 'user-1', id: { not: 'session-1' } },
    });
    expect(tx.emailVerificationChallenge.updateMany).toHaveBeenCalledWith({
      where: { ownerUserId: 'user-1', purpose: 'reset', consumedAt: null },
      data: { consumedAt: expect.any(Date) },
    });
    await expect(service.changePassword('user-1', 'session-1', input, '127.0.0.1'))
      .rejects.toMatchObject({ response: { error: { code: 'email_verification_failed' } } });
  });

  test('rejects password change without a matching confirmation', async () => {
    await expect(service.changePassword('user-1', 'session-1', {
      currentPassword: 'old-password', newPassword: 'new-password-123', confirmPassword: 'wrong-password',
      emailChallengeId: 'challenge', emailCode: '123456',
    }, '127.0.0.1')).rejects.toMatchObject({ response: { error: { code: 'invalid_input' } } });
    expect(tx.userAccount.updateMany).not.toHaveBeenCalled();
  });

  test('requires the correct old password before sending a change code', async () => {
    prisma.userAccount.findUnique.mockResolvedValue({
      id: 'user-1', email: 'user@example.com', emailVerifiedAt: new Date(), passwordHash: 'old-hash',
    });
    jest.mocked(argon2.verify).mockResolvedValueOnce(false);
    await expect(service.requestPasswordChangeEmailCode('user-1', 'wrong-password', '127.0.0.1'))
      .rejects.toMatchObject({ response: { error: { code: 'invalid_credentials' } } });
    expect(emailMailer.sendCode).not.toHaveBeenCalled();
  });

  test('does not update a password for an incorrect change code', async () => {
    prisma.userAccount.findUnique.mockResolvedValue({
      id: 'user-1', email: 'user@example.com', emailVerifiedAt: new Date(), passwordHash: 'old-hash',
    });
    const challenge = await service.requestPasswordChangeEmailCode('user-1', 'old-password', '127.0.0.1');
    const code = emailMailer.sendCode.mock.calls[0][1] === '000000' ? '000001' : '000000';
    await expect(service.changePassword('user-1', 'session-1', {
      currentPassword: 'old-password', newPassword: 'new-password-123', confirmPassword: 'new-password-123',
      emailChallengeId: challenge.data.challengeId, emailCode: code,
    }, '127.0.0.1')).rejects.toMatchObject({ response: { error: { code: 'email_verification_failed' } } });
    expect(emailChallengeRow?.attemptCount).toBe(1);
    expect(tx.userAccount.updateMany).not.toHaveBeenCalled();
  });

  test('rejects a stale session inside the password change transaction', async () => {
    prisma.userAccount.findUnique.mockResolvedValue({
      id: 'user-1', email: 'user@example.com', emailVerifiedAt: new Date(), passwordHash: 'old-hash',
    });
    const challenge = await service.requestPasswordChangeEmailCode('user-1', 'old-password', '127.0.0.1');
    tx.accountSession.findUnique.mockResolvedValueOnce(null);
    await expect(service.changePassword('user-1', 'stale-session', {
      currentPassword: 'old-password', newPassword: 'new-password-123', confirmPassword: 'new-password-123',
      emailChallengeId: challenge.data.challengeId, emailCode: emailMailer.sendCode.mock.calls[0][1],
    }, '127.0.0.1')).rejects.toMatchObject({ response: { error: { code: 'account_session_invalid' } } });
    expect(tx.accountSession.deleteMany).not.toHaveBeenCalled();
  });

  test('binds an account deletion email code to its account owner', async () => {
    prisma.userAccount = {
      findUnique: jest.fn().mockResolvedValue({
        id: 'user-1',
        email: 'user@example.com',
        emailVerifiedAt: new Date(),
        passwordHash: 'argon-hash',
      }),
    };
    const challenge = await service.requestAccountDeletionEmailCode(
      'user-1',
      'secret-pass-123',
      '127.0.0.1',
    );
    const code = emailMailer.sendCode.mock.calls[0][1] as string;
    prisma.userAccount.findUnique.mockResolvedValue({
      id: 'user-2',
      email: 'user@example.com',
      emailVerifiedAt: new Date(),
      passwordHash: 'argon-hash',
    });

    await expect(service.deleteAccount(
      'user-2',
      'secret-pass-123',
      challenge.data.challengeId,
      code,
    )).rejects.toMatchObject({
      response: { error: { code: 'email_verification_failed' } },
    });
    expect(emailChallengeRow?.consumedAt).toBeUndefined();
    expect(emailChallengeRow?.attemptCount).toBe(0);
  });

  test('replaces the prior active session on successful login', async () => {
    captchaRow = { id: 'login-challenge', purpose: 'login', targetX: 210 };
    jest.mocked(argon2.verify).mockResolvedValue(true);
    prisma.userAccount = {
      findUnique: jest.fn().mockResolvedValue({
        id: 'user-1',
        username: 'travel_user',
        passwordHash: 'argon-hash',
      }),
    };

    const response = await service.login({
      username: 'Travel_User',
      password: 'secret-pass-123',
      captcha: { challengeId: captchaRow.id, x: captchaRow.targetX },
    }, '127.0.0.1');

    expect(response.data.user.id).toBe('user-1');
    expect(tx.userAccount.updateMany).toHaveBeenCalledWith({
      where: { id: 'user-1', passwordHash: 'argon-hash' },
      data: { updatedAt: expect.any(Date) },
    });
    expect(tx.accountSession.deleteMany).toHaveBeenCalledWith({ where: { userId: 'user-1' } });
    expect(tx.accountSession.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ userId: 'user-1', id: expect.any(String) }),
    });
  });

  test('keeps a retryable cleanup job and reports pending when account media removal fails', async () => {
    const deletionTx = new Proxy<Record<string, any>>({}, {
      get: (_target, property: string) => {
        if (property === 'emailVerificationChallenge') return emailChallengeModel;
        if (property === 'chatConversation') return {
          findMany: jest.fn().mockResolvedValue([]),
          deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
        };
        if (property === 'userAccount') return { delete: jest.fn().mockResolvedValue({ id: 'user-1' }) };
        return {
          create: jest.fn().mockResolvedValue({}),
          deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
        };
      },
    });
    prisma.userAccount = {
      findUnique: jest.fn().mockResolvedValue({
        id: 'user-1',
        email: 'user@example.com',
        emailVerifiedAt: new Date(),
        passwordHash: 'argon-hash',
      }),
    };
    prisma.accountDeletionJob = {
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
    };
    prisma.$transaction = jest.fn(async callback => callback(deletionTx));
    assets.deleteAccountAssets.mockRejectedValueOnce(new Error('storage unavailable'));
    jest.spyOn(
      service as unknown as { scheduleDeletionRetry: () => void },
      'scheduleDeletionRetry',
    ).mockImplementation(() => undefined);

    const deletionChallenge = await service.requestAccountDeletionEmailCode(
      'user-1',
      'secret-pass-123',
      '127.0.0.1',
    );
    const code = emailMailer.sendCode.mock.calls[0][1] as string;
    await expect(service.deleteAccount(
      'user-1',
      'secret-pass-123',
      deletionChallenge.data.challengeId,
      code,
    )).rejects.toMatchObject({
      response: { error: { code: 'account_cleanup_pending' } },
    });
    expect(prisma.accountDeletionJob.updateMany).toHaveBeenCalledWith({
      where: { ownerUserId: 'user-1', status: 'pending' },
      data: { attemptCount: { increment: 1 }, lastFailureCode: 'file_cleanup_failed' },
    });
    expect(generationPhotos.clearOwner).toHaveBeenCalledWith('user-1');
  });
});
