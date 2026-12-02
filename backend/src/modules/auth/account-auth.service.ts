import {
  BadRequestException,
  ConflictException,
  Injectable,
  HttpException,
  HttpStatus,
  ServiceUnavailableException,
  UnauthorizedException,
  Logger,
  OnModuleInit,
} from '@nestjs/common';
import { randomBytes, randomInt, randomUUID, createHmac, timingSafeEqual } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import * as argon2 from 'argon2';
import { PrismaService } from '../../common/prisma.service';
import { TemporaryGenerationPhotoStore } from '../../common/temporary-generation-photo-store';
import { PhotoAssetService } from '../photos/photo-asset.service';
import { signAccountToken, verifyAccountToken } from './account-token';
import { EmailVerificationMailer, type EmailVerificationPurpose } from './email-verification-mailer';
import { CAPTCHA_HEIGHT, CAPTCHA_PIECE_SIZE, CAPTCHA_WIDTH, chooseCaptchaPositions, createCaptchaImage } from './captcha-image';

const CAPTCHA_TTL_MS = 2 * 60 * 1000;
const EMAIL_CODE_TTL_MS = 10 * 60 * 1000;
const EMAIL_CODE_COOLDOWN_MS = 60 * 1000;
const EMAIL_CODE_MAX_ATTEMPTS = 5;
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const USERNAME_PATTERN = /^[a-z0-9_]{4,32}$/;
const RESET_PASSWORD_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';

type CaptchaPurpose = 'register' | 'login' | 'reset';

function authError(code: string, message: string, status = 400) {
  const payload = { ok: false, error: { code, message, retryable: false } };
  if (status === 401) return new UnauthorizedException(payload);
  if (status === 409) return new ConflictException(payload);
  if (status === 429) return new HttpException(payload, HttpStatus.TOO_MANY_REQUESTS);
  if (status >= 500) return new ServiceUnavailableException(payload);
  return new BadRequestException(payload);
}

function emailCooldownError(retryAfterSeconds: number) {
  return new HttpException({
    ok: false,
    error: { code: 'email_code_cooldown', message: '验证码发送过于频繁，请稍后再试。', retryable: true, retryAfterSeconds },
  }, HttpStatus.TOO_MANY_REQUESTS);
}

function normalizeUsername(input: unknown) {
  if (typeof input !== 'string') return undefined;
  const value = input.trim().toLowerCase();
  return USERNAME_PATTERN.test(value) ? value : undefined;
}

function validPassword(input: unknown): input is string {
  return typeof input === 'string' && input.length >= 8 && input.length <= 128;
}

function normalizeEmail(input: unknown) {
  if (typeof input !== 'string') return undefined;
  const value = input.trim().toLowerCase();
  if (value.length > 320 || value.length < 6) return undefined;
  const parts = value.split('@');
  if (parts.length !== 2 || !parts[0] || parts[0].length > 64) return undefined;
  const [local, domain] = parts;
  if (domain.length > 253 || !domain.includes('.')
    || !/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+$/.test(local)
    || !/^[a-z0-9.-]+$/.test(domain)
    || domain.split('.').some(label => !label || label.startsWith('-') || label.endsWith('-'))) {
    return undefined;
  }
  return value;
}

function captchaPurpose(input: unknown): CaptchaPurpose | undefined {
  return input === 'login' || input === 'register' || input === 'reset' ? input : undefined;
}

@Injectable()
export class AccountAuthService implements OnModuleInit {
  private readonly logger = new Logger(AccountAuthService.name);
  private deletionRetryTimer?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly prisma: PrismaService,
    private readonly assets: PhotoAssetService,
    private readonly generationPhotos: TemporaryGenerationPhotoStore,
    private readonly emailMailer: EmailVerificationMailer,
  ) {}

  async onModuleInit() {
    await this.processPendingDeletionJobs();
  }

  async createCaptcha(input: unknown, address: string) {
    const purpose = captchaPurpose(input);
    if (!purpose) throw authError('invalid_input', '验证请求无效。');
    await this.checkRateLimit(`captcha-ip:${address}`, 30, 60 * 60 * 1000);

    const now = new Date();
    const id = randomUUID();
    const seed = randomBytes(16).toString('hex');
    const { targetX, targetY, left, right } = chooseCaptchaPositions();
    const { background, piece } = await createCaptchaImage(targetX, targetY, targetX === left ? right : left);
    await this.prisma.captchaChallenge.create({
      data: {
        id,
        purpose,
        targetX,
        imageSeed: seed,
        expiresAt: new Date(now.getTime() + CAPTCHA_TTL_MS),
      },
    });
    await this.prisma.captchaChallenge.deleteMany({ where: { expiresAt: { lt: now } } });

    return {
      ok: true,
      data: {
        challengeId: id,
        background: `data:image/png;base64,${background.toString('base64')}`,
        piece: `data:image/png;base64,${piece.toString('base64')}`,
        width: CAPTCHA_WIDTH,
        height: CAPTCHA_HEIGHT,
        pieceTop: targetY,
        pieceSize: CAPTCHA_PIECE_SIZE,
        expiresAt: new Date(now.getTime() + CAPTCHA_TTL_MS).toISOString(),
      },
    };
  }

  async requestRegistrationEmailCode(input: unknown, address: string) {
    const request = this.readEmailCodeRequest(input);
    await this.checkRateLimit(`register-email-ip:${address}`, 10, 60 * 60 * 1000);
    if (!await this.consumeCaptcha(request.challengeId, 'register', request.x)) {
      throw authError('captcha_failed', '图形验证未通过，请重新验证。');
    }
    await this.checkRateLimit(`register-email:${request.email}`, 5, 60 * 60 * 1000);
    const existing = await this.prisma.userAccount.findUnique({
      where: { email: request.email },
      select: { id: true },
    });
    if (existing) {
      throw authError('email_already_registered', '该邮箱已注册，请直接登录或找回密码。', 409);
    }
    const cooldown = await this.reserveEmailCodeCooldown(request.email, 'register');
    return this.issueEmailCode(request.email, 'register', undefined, cooldown);
  }

  async requestPasswordResetEmailCode(input: unknown, address: string) {
    const request = this.readEmailCodeRequest(input);
    await this.checkRateLimit(`reset-email-ip:${address}`, 10, 60 * 60 * 1000);
    if (!await this.consumeCaptcha(request.challengeId, 'reset', request.x)) {
      throw authError('captcha_failed', '图形验证未通过，请重新验证。');
    }
    await this.checkRateLimit(`reset-email:${request.email}`, 5, 60 * 60 * 1000);
    const cooldown = await this.reserveEmailCodeCooldown(request.email, 'reset');
    const account = await this.prisma.userAccount.findUnique({
      where: { email: request.email },
      select: { id: true, emailVerifiedAt: true },
    });
    if (!account?.emailVerifiedAt) {
      await this.completeEmailCodeCooldown(cooldown);
      return {
        ok: true,
        data: { challengeId: randomUUID(), expiresAt: new Date(Date.now() + EMAIL_CODE_TTL_MS).toISOString() },
      };
    }
    return this.issueEmailCode(request.email, 'reset', account.id, cooldown);
  }

  async resetPassword(input: unknown, address: string) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw authError('invalid_input', '密码找回请求无效。');
    }
    const value = input as Record<string, unknown>;
    const email = normalizeEmail(value.email);
    const challengeId = typeof value.emailChallengeId === 'string' && value.emailChallengeId.length <= 64
      ? value.emailChallengeId : undefined;
    const code = typeof value.emailCode === 'string' && /^\d{6}$/.test(value.emailCode)
      ? value.emailCode : undefined;
    if (!email || !challengeId || !code) throw authError('invalid_input', '请输入有效邮箱和验证码。');
    await this.checkRateLimit(`reset-submit-ip:${address}`, 30, 60 * 60 * 1000);
    await this.checkRateLimit(`reset-submit-email:${email}`, 10, 60 * 60 * 1000);
    const account = await this.prisma.userAccount.findUnique({
      where: { email },
      select: { id: true, username: true, emailVerifiedAt: true },
    });
    if (!account?.emailVerifiedAt) {
      throw authError('email_verification_failed', '邮箱验证码无效、已过期或已使用。');
    }
    const password = Array.from({ length: 8 }, () =>
      RESET_PASSWORD_ALPHABET[randomInt(RESET_PASSWORD_ALPHABET.length)]).join('');
    const passwordHash = await argon2.hash(password, {
      type: argon2.argon2id, memoryCost: 19_456, timeCost: 2, parallelism: 1,
    });
    const reset = await this.prisma.$transaction(async tx => {
      if (!await this.consumeEmailCode(tx, {
        challengeId, email, purpose: 'reset', ownerUserId: account.id, code,
      })) return false;
      const updated = await tx.userAccount.updateMany({
        where: { id: account.id, email },
        data: { passwordHash },
      });
      if (updated.count !== 1) throw authError('email_verification_failed', '邮箱验证码无效、已过期或已使用。');
      await tx.accountSession.deleteMany({ where: { userId: account.id } });
      // Roll back the password and challenge if SMTP rejects the message.
      await this.emailMailer.sendResetPassword(email, account.username, password);
      return true;
    }, { maxWait: 10_000, timeout: 60_000 });
    if (!reset) throw authError('email_verification_failed', '邮箱验证码无效、已过期或已使用。');
    return { ok: true };
  }

  async requestAccountDeletionEmailCode(userId: string, passwordInput: unknown, address: string) {
    await this.checkRateLimit(`delete-email-ip:${address}`, 5, 60 * 60 * 1000);
    if (!validPassword(passwordInput)) throw authError('invalid_input', '请输入当前密码。');
    const account = await this.prisma.userAccount.findUnique({
      where: { id: userId },
      select: { id: true, email: true, emailVerifiedAt: true, passwordHash: true },
    });
    if (!account || !await argon2.verify(account.passwordHash, passwordInput).catch(() => false)) {
      throw authError('invalid_credentials', '密码不正确，无法发送注销验证码。', 401);
    }
    if (!account.emailVerifiedAt) {
      throw authError('account_email_unverified', '该账号没有可用的已验证邮箱。', 400);
    }
    await this.checkRateLimit(`delete-email-user:${userId}`, 3, 60 * 60 * 1000);
    await this.checkRateLimit(`delete-email-address:${account.email}`, 3, 60 * 60 * 1000);
    const challenge = await this.issueEmailCode(account.email, 'delete', userId);
    return {
      ok: true,
      data: {
        ...challenge.data,
        maskedEmail: this.maskEmail(account.email),
      },
    };
  }

  async requestPasswordChangeEmailCode(userId: string, passwordInput: unknown, address: string) {
    await this.checkRateLimit(`change-code-ip:${address}`, 10, 60 * 60 * 1000);
    await this.checkRateLimit(`change-code-user:${userId}`, 5, 60 * 60 * 1000);
    if (!validPassword(passwordInput)) throw authError('invalid_input', '请输入当前密码。');
    const account = await this.prisma.userAccount.findUnique({
      where: { id: userId },
      select: { id: true, email: true, emailVerifiedAt: true, passwordHash: true },
    });
    if (!account || !await argon2.verify(account.passwordHash, passwordInput).catch(() => false)) {
      throw authError('invalid_credentials', '当前密码不正确。', 401);
    }
    if (!account.emailVerifiedAt) throw authError('account_email_unverified', '该账号没有可用的已验证邮箱。');
    const challenge = await this.issueEmailCode(account.email, 'change', userId);
    return { ok: true, data: { ...challenge.data, maskedEmail: this.maskEmail(account.email) } };
  }

  async changePassword(userId: string, sessionId: string, input: unknown, address: string) {
    await this.checkRateLimit(`change-password-ip:${address}`, 30, 60 * 60 * 1000);
    await this.checkRateLimit(`change-password-user:${userId}`, 10, 60 * 60 * 1000);
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw authError('invalid_input', '修改密码请求无效。');
    }
    const value = input as Record<string, unknown>;
    if (!validPassword(value.currentPassword) || !validPassword(value.newPassword)
      || value.newPassword !== value.confirmPassword || value.newPassword === value.currentPassword
      || typeof value.emailChallengeId !== 'string' || !value.emailChallengeId || value.emailChallengeId.length > 64
      || typeof value.emailCode !== 'string' || !/^\d{6}$/.test(value.emailCode)) {
      throw authError('invalid_input', '请检查当前密码、新密码和邮箱验证码。');
    }
    const account = await this.prisma.userAccount.findUnique({
      where: { id: userId },
      select: { id: true, email: true, emailVerifiedAt: true, passwordHash: true },
    });
    if (!account || !await argon2.verify(account.passwordHash, value.currentPassword).catch(() => false)) {
      throw authError('invalid_credentials', '当前密码不正确。', 401);
    }
    if (!account.emailVerifiedAt) throw authError('account_email_unverified', '该账号没有可用的已验证邮箱。');
    const passwordHash = await argon2.hash(value.newPassword, {
      type: argon2.argon2id, memoryCost: 19_456, timeCost: 2, parallelism: 1,
    });
    const now = new Date();
    const changed = await this.prisma.$transaction(async tx => {
      if (!await this.consumeEmailCode(tx, {
        challengeId: value.emailChallengeId as string,
        email: account.email,
        purpose: 'change',
        ownerUserId: userId,
        code: value.emailCode as string,
      })) return false;
      const updated = await tx.userAccount.updateMany({
        where: { id: userId, email: account.email, passwordHash: account.passwordHash },
        data: { passwordHash },
      });
      if (updated.count !== 1) throw authError('invalid_credentials', '当前密码不正确。', 401);
      const session = await tx.accountSession.findUnique({
        where: { id: sessionId }, select: { userId: true, expiresAt: true, revokedAt: true },
      });
      if (!session || session.userId !== userId || session.revokedAt || session.expiresAt <= now) {
        throw authError('account_session_invalid', '登录状态已失效，请重新登录。', 401);
      }
      await tx.accountSession.deleteMany({ where: { userId, id: { not: sessionId } } });
      await tx.emailVerificationChallenge.updateMany({
        where: { ownerUserId: userId, purpose: 'reset', consumedAt: null },
        data: { consumedAt: now },
      });
      return true;
    });
    if (!changed) throw authError('email_verification_failed', '邮箱验证码无效、已过期或已使用。');
    return { ok: true };
  }

  async register(input: unknown, address: string) {
    const data = this.readRegistrationInput(input);
    await this.checkRateLimit(`register-ip:${address}`, 20, 60 * 60 * 1000);
    const username = normalizeUsername(data.username);
    const email = normalizeEmail(data.email);
    const emailChallengeId = data.emailChallengeId;
    if (!username || !email || !validPassword(data.password)
      || !emailChallengeId || emailChallengeId.length > 64 || !/^\d{6}$/.test(data.emailCode)) {
      throw authError('invalid_credentials_format', '用户名、邮箱、密码或验证码格式不符合要求。');
    }

    const passwordHash = await argon2.hash(data.password, {
      type: argon2.argon2id,
      memoryCost: 19_456,
      timeCost: 2,
      parallelism: 1,
    });
    const userId = randomUUID();
    const sessionId = randomUUID();
    const now = new Date();
    const expiresAt = new Date(now.getTime() + SESSION_TTL_MS);
    let emailVerified: boolean;
    try {
      emailVerified = await this.prisma.$transaction(async tx => {
        if (!await this.consumeEmailCode(tx, {
          challengeId: emailChallengeId,
          email,
          purpose: 'register',
          code: data.emailCode,
        })) return false;
        await tx.userAccount.create({
          data: { id: userId, username, email, emailVerifiedAt: now, passwordHash },
        });
        await tx.accountSession.create({ data: { id: sessionId, userId, expiresAt } });
        return true;
      });
    } catch (error) {
      if ((error as { code?: unknown })?.code === 'P2002') {
        throw authError('account_unavailable', '该用户名或邮箱暂不可用。', 409);
      }
      throw error;
    }
    if (!emailVerified) {
      throw authError('email_verification_failed', '邮箱验证码无效、已过期或已使用。');
    }
    return this.sessionResponse(userId, sessionId, username, now);
  }

  async login(input: unknown, address: string) {
    const data = this.readAuthInput(input);
    await this.checkRateLimit(`login-ip:${address}`, 80, 60 * 60 * 1000);
    const username = normalizeUsername(data.username);
    const rateKey = username ? `login-user:${username}` : 'login-user:invalid';
    await this.checkRateLimit(rateKey, 20, 15 * 60 * 1000);
    if (!await this.consumeCaptcha(data.challengeId, 'login', data.x)) {
      throw authError('captcha_failed', '图形验证未通过，请重新验证。');
    }

    const account = username
      ? await this.prisma.userAccount.findUnique({ where: { username } })
      : null;
    const password = typeof data.password === 'string' && data.password.length <= 128 ? data.password : '';
    let passwordMatches = false;
    if (account) {
      passwordMatches = await argon2.verify(account.passwordHash, password).catch(() => false);
    } else {
      await argon2.hash(password || 'invalid-password-placeholder', {
        type: argon2.argon2id,
        memoryCost: 19_456,
        timeCost: 2,
        parallelism: 1,
      });
    }
    if (!account || !passwordMatches) {
      throw authError('invalid_credentials', '用户名或密码不正确。', 401);
    }

    const now = new Date();
    const sessionId = randomUUID();
    const expiresAt = new Date(now.getTime() + SESSION_TTL_MS);
    await this.prisma.$transaction(async tx => {
      const updated = await tx.userAccount.updateMany({
        where: { id: account.id, passwordHash: account.passwordHash },
        data: { updatedAt: now },
      });
      if (updated.count !== 1) throw authError('invalid_credentials', '用户名或密码不正确。', 401);
      await tx.accountSession.deleteMany({ where: { userId: account.id } });
      await tx.accountSession.create({ data: { id: sessionId, userId: account.id, expiresAt } });
    });
    return this.sessionResponse(account.id, sessionId, account.username, now);
  }

  async getCurrentAccount(userId: string) {
    const account = await this.prisma.userAccount.findUnique({
      where: { id: userId },
      select: { id: true, username: true, createdAt: true },
    });
    if (!account) throw authError('account_not_found', '账号不存在或已注销。', 401);
    return { ok: true, data: account };
  }

  async logout(sessionId: string) {
    await this.prisma.accountSession.updateMany({
      where: { id: sessionId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    return { ok: true };
  }

  async deleteAccount(
    userId: string,
    passwordInput: unknown,
    emailChallengeIdInput: unknown,
    emailCodeInput: unknown,
  ) {
    if (!validPassword(passwordInput)) throw authError('invalid_input', '请输入当前密码。');
    const emailChallengeId = typeof emailChallengeIdInput === 'string' && emailChallengeIdInput.length <= 64
      ? emailChallengeIdInput
      : undefined;
    const emailCode = typeof emailCodeInput === 'string' && /^\d{6}$/.test(emailCodeInput)
      ? emailCodeInput
      : undefined;
    if (!emailChallengeId || !emailCode) {
      throw authError('invalid_input', '请输入邮箱验证码。');
    }
    const account = await this.prisma.userAccount.findUnique({
      where: { id: userId },
      select: { id: true, email: true, emailVerifiedAt: true, passwordHash: true },
    });
    if (!account || !await argon2.verify(account.passwordHash, passwordInput).catch(() => false)) {
      throw authError('invalid_credentials', '密码不正确，账号未注销。', 401);
    }
    if (!account.emailVerifiedAt) {
      throw authError('account_email_unverified', '该账号没有可用的已验证邮箱。', 400);
    }
    const emailVerified = await this.prisma.$transaction(async tx => {
      if (!await this.consumeEmailCode(tx, {
        challengeId: emailChallengeId,
        email: account.email,
        purpose: 'delete',
        ownerUserId: userId,
        code: emailCode,
      })) return false;
      await tx.accountDeletionJob.create({
        data: { id: randomUUID(), ownerUserId: userId, status: 'pending' },
      });
      const conversations = await tx.chatConversation.findMany({
        where: { ownerUserId: userId },
        select: { id: true },
      });
      const conversationIds = conversations.map(item => item.id);

      await tx.discoveryLike.deleteMany({ where: { ownerUserId: userId } });
      await tx.discoveryStory.deleteMany({ where: { ownerUserId: userId } });
      await tx.generationJob.deleteMany({ where: { ownerUserId: userId } });
      await tx.saveCommand.deleteMany({ where: { ownerUserId: userId } });
      await tx.draft.deleteMany({ where: { ownerUserId: userId } });
      await tx.diaryPhotoCopy.deleteMany({ where: { ownerUserId: userId } });
      await tx.materialPhoto.deleteMany({ where: { ownerUserId: userId } });
      await tx.materialPhotoQuota.deleteMany({ where: { ownerUserId: userId } });

      await tx.chatDailyAnchorSource.deleteMany({ where: { ownerUserId: userId } });
      await tx.chatAnchorCorrectionCommand.deleteMany({ where: { ownerUserId: userId } });
      await tx.chatAnchorCorrection.deleteMany({ where: { ownerUserId: userId } });
      await tx.chatMessage.deleteMany({ where: { conversationId: { in: conversationIds } } });
      await tx.chatTurn.deleteMany({ where: { ownerUserId: userId } });
      await tx.chatConversation.deleteMany({ where: { ownerUserId: userId } });

      await tx.anchorCorrectionCommand.deleteMany({ where: { ownerUserId: userId } });
      await tx.anchorCorrection.deleteMany({ where: { ownerUserId: userId } });
      await tx.diaryAnchor.deleteMany({ where: { ownerUserId: userId } });
      await tx.diaryAnchorExtraction.deleteMany({ where: { ownerUserId: userId } });
      await tx.chatDailyAnchor.deleteMany({ where: { ownerUserId: userId } });

      await tx.growthFlower.deleteMany({ where: { ownerUserId: userId } });
      await tx.growthRecognitionRun.deleteMany({ where: { ownerUserId: userId } });
      await tx.growthMilestone.deleteMany({ where: { ownerUserId: userId } });
      await tx.growthInsightReport.deleteMany({ where: { ownerUserId: userId } });
      await tx.growthReportJob.deleteMany({ where: { ownerUserId: userId } });
      await tx.diary.deleteMany({ where: { ownerUserId: userId } });

      await tx.emailVerificationChallenge.deleteMany({
        where: { OR: [{ ownerUserId: userId }, { email: account.email }] },
      });
      await tx.accountSession.deleteMany({ where: { userId } });
      await tx.authRateLimit.deleteMany({ where: { id: { in: [`discovery:report:${userId}`, `discovery:block:${userId}`] } } });
      await tx.userAccount.delete({ where: { id: userId } });
      return true;
    });
    if (!emailVerified) {
      throw authError('email_verification_failed', '邮箱验证码无效、已过期或已使用。');
    }
    await this.finishDeletion(userId);
    return { ok: true };
  }

  private async processPendingDeletionJobs() {
    const jobs = await this.prisma.accountDeletionJob.findMany({
      where: { status: 'pending' },
      select: { ownerUserId: true },
      take: 100,
    });
    for (const job of jobs) {
      try {
        await this.finishDeletion(job.ownerUserId);
      } catch {
        this.logger.warn('Account data cleanup will be retried.');
      }
    }
  }

  private async finishDeletion(userId: string) {
    const results = await Promise.allSettled([
      this.assets.deleteAccountAssets(userId),
      this.generationPhotos.clearOwner(userId),
    ]);
    if (results.some(result => result.status === 'rejected')) {
      await this.prisma.accountDeletionJob.updateMany({
        where: { ownerUserId: userId, status: 'pending' },
        data: { attemptCount: { increment: 1 }, lastFailureCode: 'file_cleanup_failed' },
      });
      this.scheduleDeletionRetry();
      throw authError('account_cleanup_pending', '账号数据已进入清理流程，请稍后查看结果。', 503);
    }
    await this.prisma.accountDeletionJob.deleteMany({ where: { ownerUserId: userId } });
  }

  private scheduleDeletionRetry() {
    if (this.deletionRetryTimer) return;
    this.deletionRetryTimer = setTimeout(() => {
      this.deletionRetryTimer = undefined;
      void this.processPendingDeletionJobs();
    }, 30_000);
    this.deletionRetryTimer.unref?.();
  }

  async authenticate(token: string) {
    const claims = verifyAccountToken(token);
    const session = await this.prisma.accountSession.findUnique({
      where: { id: claims.sid },
      select: { userId: true, expiresAt: true, revokedAt: true },
    });
    if (
      !session || session.userId !== claims.sub || session.revokedAt
      || session.expiresAt.getTime() <= Date.now()
    ) throw authError('account_session_invalid', '登录状态已失效，请重新登录。', 401);
    return claims;
  }

  private readEmailCodeRequest(input: unknown) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw authError('invalid_input', '邮箱验证请求无效。');
    }
    const value = input as Record<string, unknown>;
    const email = normalizeEmail(value.email);
    const captcha = value.captcha;
    if (!email || !captcha || typeof captcha !== 'object' || Array.isArray(captcha)) {
      throw authError('invalid_input', '请输入有效邮箱并完成图形验证。');
    }
    const proof = captcha as Record<string, unknown>;
    if (typeof proof.challengeId !== 'string' || proof.challengeId.length > 64
      || typeof proof.x !== 'number' || !Number.isFinite(proof.x)) {
      throw authError('invalid_input', '图形验证参数无效。');
    }
    return { email, challengeId: proof.challengeId, x: Math.round(proof.x) };
  }

  private readRegistrationInput(input: unknown) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw authError('invalid_input', '注册请求无效。');
    }
    const value = input as Record<string, unknown>;
    return {
      username: value.username,
      password: value.password,
      email: value.email,
      emailChallengeId: typeof value.emailChallengeId === 'string' ? value.emailChallengeId : undefined,
      emailCode: typeof value.emailCode === 'string' ? value.emailCode : '',
    };
  }

  private async issueEmailCode(
    email: string,
    purpose: EmailVerificationPurpose,
    ownerUserId?: string,
    reservation?: { id: string; expiresAt: Date },
  ) {
    const now = new Date();
    const cooldown = reservation ?? await this.reserveEmailCodeCooldown(email, purpose);
    const challengeId = randomUUID();
    const code = randomInt(0, 1_000_000).toString().padStart(6, '0');
    const expiresAt = new Date(now.getTime() + EMAIL_CODE_TTL_MS);
    await this.prisma.emailVerificationChallenge.upsert({
      where: { email_purpose: { email, purpose } },
      create: {
        id: challengeId,
        email,
        purpose,
        ownerUserId: ownerUserId ?? null,
        codeHash: this.emailCodeHash(challengeId, email, purpose, code),
        expiresAt,
      },
      update: {
        id: challengeId,
        ownerUserId: ownerUserId ?? null,
        codeHash: this.emailCodeHash(challengeId, email, purpose, code),
        attemptCount: 0,
        expiresAt,
        consumedAt: null,
        createdAt: now,
      },
    });
    await this.prisma.emailVerificationChallenge.deleteMany({
      where: { expiresAt: { lt: now }, NOT: { id: challengeId } },
    });
    try {
      await this.emailMailer.sendCode(email, code, purpose);
    } catch (error) {
      await this.prisma.emailVerificationChallenge.deleteMany({ where: { id: challengeId } });
      await this.prisma.authRateLimit.deleteMany({ where: { id: cooldown.id, expiresAt: cooldown.expiresAt } });
      throw error;
    }
    await this.completeEmailCodeCooldown(cooldown);
    return {
      ok: true,
      data: { challengeId, expiresAt: expiresAt.toISOString() },
    };
  }

  private async completeEmailCodeCooldown(cooldown: { id: string; expiresAt: Date }) {
    await this.prisma.authRateLimit.updateMany({
      where: { id: cooldown.id, expiresAt: cooldown.expiresAt },
      data: { expiresAt: new Date(Date.now() + EMAIL_CODE_COOLDOWN_MS) },
    });
  }

  private async reserveEmailCodeCooldown(email: string, purpose: EmailVerificationPurpose) {
    const secret = process.env.ACCOUNT_AUTH_JWT_SECRET;
    if (!secret || Buffer.byteLength(secret) < 32) {
      throw new ServiceUnavailableException({
        ok: false, error: { code: 'auth_unavailable', message: '账号服务暂不可用。', retryable: false },
      });
    }
    const now = new Date();
    const id = createHmac('sha256', secret).update(`email-code-cooldown-v2:${purpose}:${email}`).digest('hex');
    const active = await this.prisma.authRateLimit.findUnique({ where: { id }, select: { expiresAt: true } });
    if (active && active.expiresAt > now) {
      throw emailCooldownError(Math.ceil((active.expiresAt.getTime() - now.getTime()) / 1000));
    }
    const existing = await this.prisma.emailVerificationChallenge.findUnique({
      where: { email_purpose: { email, purpose } },
      select: { createdAt: true },
    });
    if (existing) {
      const remaining = existing.createdAt.getTime() + EMAIL_CODE_COOLDOWN_MS - now.getTime();
      if (remaining > 0) throw emailCooldownError(Math.ceil(remaining / 1000));
    }
    const expiresAt = new Date(now.getTime() + EMAIL_CODE_COOLDOWN_MS);
    const updated = await this.prisma.authRateLimit.updateMany({
      where: { id, expiresAt: { lte: now } },
      data: { count: 1, expiresAt },
    });
    if (updated.count === 1) return { id, expiresAt };
    try {
      await this.prisma.authRateLimit.create({ data: { id, count: 1, expiresAt } });
      return { id, expiresAt };
    } catch (error) {
      if ((error as { code?: unknown })?.code !== 'P2002') throw error;
      const competing = await this.prisma.authRateLimit.findUnique({ where: { id }, select: { expiresAt: true } });
      const remaining = competing ? competing.expiresAt.getTime() - Date.now() : EMAIL_CODE_COOLDOWN_MS;
      throw emailCooldownError(Math.max(1, Math.ceil(remaining / 1000)));
    }
  }

  private async consumeEmailCode(
    tx: Prisma.TransactionClient,
    input: {
      challengeId: string;
      email: string;
      purpose: EmailVerificationPurpose;
      ownerUserId?: string;
      code: string;
    },
  ) {
    const now = new Date();
    const challenge = await tx.emailVerificationChallenge.findFirst({
      where: {
        id: input.challengeId,
        email: input.email,
        purpose: input.purpose,
        ownerUserId: input.ownerUserId ?? null,
        consumedAt: null,
        expiresAt: { gt: now },
        attemptCount: { lt: EMAIL_CODE_MAX_ATTEMPTS },
      },
      select: { codeHash: true },
    });
    if (!challenge) return false;

    const expected = Buffer.from(challenge.codeHash, 'hex');
    const received = Buffer.from(
      this.emailCodeHash(input.challengeId, input.email, input.purpose, input.code),
      'hex',
    );
    if (expected.length !== received.length || !timingSafeEqual(expected, received)) {
      await tx.emailVerificationChallenge.updateMany({
        where: {
          id: input.challengeId,
          consumedAt: null,
          attemptCount: { lt: EMAIL_CODE_MAX_ATTEMPTS },
        },
        data: { attemptCount: { increment: 1 } },
      });
      return false;
    }
    const consumed = await tx.emailVerificationChallenge.updateMany({
      where: {
        id: input.challengeId,
        email: input.email,
        purpose: input.purpose,
        ownerUserId: input.ownerUserId ?? null,
        consumedAt: null,
        expiresAt: { gt: now },
        attemptCount: { lt: EMAIL_CODE_MAX_ATTEMPTS },
      },
      data: { consumedAt: now },
    });
    return consumed.count === 1;
  }

  private emailCodeHash(challengeId: string, email: string, purpose: EmailVerificationPurpose, code: string) {
    const secret = process.env.ACCOUNT_AUTH_JWT_SECRET;
    if (!secret || Buffer.byteLength(secret) < 32) {
      throw new ServiceUnavailableException({
        ok: false,
        error: { code: 'auth_unavailable', message: '账号服务暂不可用。', retryable: false },
      });
    }
    return createHmac('sha256', secret)
      .update(`${challengeId}:${email}:${purpose}:${code}`)
      .digest('hex');
  }

  private maskEmail(email: string) {
    const [local, domain] = email.split('@');
    return `${local.slice(0, 1)}***@${domain}`;
  }

  private readAuthInput(input: unknown) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw authError('invalid_input', '账号请求无效。');
    }
    const value = input as Record<string, unknown>;
    const captcha = value.captcha;
    if (!captcha || typeof captcha !== 'object' || Array.isArray(captcha)) {
      throw authError('invalid_input', '请完成图形验证。');
    }
    const proof = captcha as Record<string, unknown>;
    if (
      typeof proof.challengeId !== 'string' || proof.challengeId.length > 64
      || typeof proof.x !== 'number' || !Number.isFinite(proof.x)
    ) throw authError('invalid_input', '图形验证参数无效。');
    return {
      username: value.username,
      password: value.password,
      challengeId: proof.challengeId,
      x: Math.round(proof.x),
    };
  }

  private async consumeCaptcha(challengeId: string, purpose: CaptchaPurpose, x: number) {
    const now = new Date();
    return this.prisma.$transaction(async tx => {
      const challenge = await tx.captchaChallenge.findFirst({
        where: { id: challengeId, purpose, consumedAt: null, expiresAt: { gt: now } },
        select: { targetX: true },
      });
      if (!challenge) return false;
      const consumed = await tx.captchaChallenge.updateMany({
        where: { id: challengeId, purpose, consumedAt: null, expiresAt: { gt: now } },
        data: { consumedAt: now },
      });
      return consumed.count === 1 && Math.abs(challenge.targetX - x) <= 5;
    });
  }

  private async checkRateLimit(key: string, limit: number, windowMs: number) {
    const secret = process.env.ACCOUNT_AUTH_JWT_SECRET;
    if (!secret || Buffer.byteLength(secret) < 32) {
      throw new ServiceUnavailableException({
        ok: false,
        error: { code: 'auth_unavailable', message: '账号服务暂不可用。', retryable: false },
      });
    }
    const now = new Date();
    const bucket = Math.floor(now.getTime() / windowMs);
    const id = createHmac('sha256', secret).update(`${key}:${bucket}`).digest('hex');
    const expiresAt = new Date((bucket + 1) * windowMs);
    let counter: { count: number };
    try {
      counter = await this.prisma.authRateLimit.upsert({
        where: { id },
        create: { id, count: 1, expiresAt },
        update: { count: { increment: 1 } },
        select: { count: true },
      });
    } catch (error) {
      if ((error as { code?: unknown })?.code !== 'P2002') throw error;
      counter = await this.prisma.authRateLimit.update({
        where: { id },
        data: { count: { increment: 1 } },
        select: { count: true },
      });
    }
    if (counter.count > limit) {
      throw authError('rate_limited', '请求过于频繁，请稍后再试。', 429);
    }
  }

  private sessionResponse(userId: string, sessionId: string, username: string, now: Date) {
    const iat = Math.floor(now.getTime() / 1000);
    const exp = iat + Math.floor(SESSION_TTL_MS / 1000);
    const accessToken = signAccountToken({ sub: userId, sid: sessionId, iat, exp });
    return {
      ok: true,
      data: {
        accessToken,
        tokenType: 'Bearer',
        expiresAt: new Date(exp * 1000).toISOString(),
        user: { id: userId, username },
      },
    };
  }
}
