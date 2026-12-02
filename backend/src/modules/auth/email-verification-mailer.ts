import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import nodemailer from 'nodemailer';

export type EmailVerificationPurpose = 'register' | 'delete' | 'reset' | 'change';

@Injectable()
export class EmailVerificationMailer {
  private readonly logger = new Logger(EmailVerificationMailer.name);

  async sendCode(email: string, code: string, purpose: EmailVerificationPurpose) {
    const subject = purpose === 'register'
      ? 'AI旅行日记注册验证码'
      : purpose === 'delete' ? 'AI旅行日记账号注销验证码'
        : purpose === 'change' ? 'AI旅行日记修改密码验证码' : 'AI旅行日记密码找回验证码';
    const text = `你的验证码是 ${code}，10 分钟内有效。若这不是你发起的操作，请忽略此邮件。`;
    await this.send(email, subject, text, `<p>你的验证码是 <strong>${code}</strong>，10 分钟内有效。</p><p>若这不是你发起的操作，请忽略此邮件。</p>`);
  }

  async sendResetPassword(email: string, username: string, password: string) {
    await this.send(
      email,
      'AI旅行日记新登录密码',
      `你的用户名是 ${username}，新密码是 ${password}。仅当应用提示找回成功时此密码才生效；如果找回失败，请重新操作。请妥善保管此邮件和密码。若不是你本人操作，请立即重新找回密码。`,
    );
  }

  async sendModerationNotice(email: string, reportId: string) {
    await this.send(email, 'AI旅行日记收到内容举报', reportId);
  }

  private async send(email: string, subject: string, text: string, html?: string) {
    const user = process.env.SMTP_USER?.trim();
    const password = process.env.SMTP_PASSWORD;
    const from = process.env.SMTP_FROM?.trim() || user;
    const host = process.env.SMTP_HOST?.trim() || 'smtp.qiye.aliyun.com';
    const port = Number(process.env.SMTP_PORT || 465);
    if (!user || !password || !from || from.toLowerCase() !== user.toLowerCase()
      || !Number.isInteger(port) || port < 1 || port > 65_535) {
      throw this.unavailable();
    }

    const transporter = nodemailer.createTransport({
      host,
      port,
      secure: port === 465,
      requireTLS: port !== 465,
      auth: { user, pass: password },
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 15_000,
    });
    try {
      await transporter.sendMail({
        from,
        to: email,
        subject,
        text,
        ...(html ? { html } : {}),
      });
    } catch {
      this.logger.warn('Email verification delivery failed.');
      throw this.unavailable();
    } finally {
      transporter.close();
    }
  }

  private unavailable() {
    return new ServiceUnavailableException({
      ok: false,
      error: {
        code: 'email_delivery_unavailable',
        message: '邮箱验证服务暂不可用，请稍后重试。',
        retryable: true,
      },
    });
  }
}
