import NextAuth from "next-auth";
import GitHub from "next-auth/providers/github";
import Credentials from "next-auth/providers/credentials";
import db from "@/lib/db";
import { phoneAvatar, maskedPhone } from "@/lib/format";

export const { handlers, auth, signIn, signOut } = NextAuth({
  providers: [
    GitHub({
      clientId: process.env.GITHUB_ID,
      clientSecret: process.env.GITHUB_SECRET,
    }),
    Credentials({
      id: "phone",
      name: "手机验证码登录",
      credentials: {
        phone: { label: "手机号", type: "tel" },
        code: { label: "验证码", type: "text" },
      },
      authorize(credentials) {
        const phone = String(credentials?.phone ?? "");
        const code = String(credentials?.code ?? "");
        if (!/^1[3-9]\d{9}$/.test(phone)) return null;

        const row = db
          .prepare("SELECT code, expires_at, attempts FROM sms_codes WHERE phone = ?")
          .get(phone) as
          | { code: string; expires_at: number; attempts: number }
          | undefined;
        if (!row || row.expires_at < Date.now()) return null;
        if (row.attempts >= 5) {
          // 错误次数过多，作废该验证码
          db.prepare("DELETE FROM sms_codes WHERE phone = ?").run(phone);
          return null;
        }
        if (row.code !== code) {
          db.prepare("UPDATE sms_codes SET attempts = attempts + 1 WHERE phone = ?").run(phone);
          return null;
        }

        // 一次性使用
        db.prepare("DELETE FROM sms_codes WHERE phone = ?").run(phone);

        const name = `手机用户 ${maskedPhone(phone)}`;
        db.prepare(
          `INSERT INTO users (login, name, avatar_url, github_url)
           VALUES (?, ?, ?, NULL)
           ON CONFLICT(login) DO UPDATE SET name=excluded.name, avatar_url=excluded.avatar_url`
        ).run(phone, name, phoneAvatar(phone));

        return { id: phone, name, image: phoneAvatar(phone) };
      },
    }),
  ],
  session: { strategy: "jwt" },
  pages: { signIn: "/login" },
  callbacks: {
    jwt({ token, profile, user }) {
      if (profile) {
        // GitHub 登录
        const login = (profile.login as string) ?? "";
        const avatar = (profile.avatar_url as string) ?? (token.picture as string) ?? "";
        const name = (profile.name as string) ?? token.name ?? login;
        token.login = login;
        token.avatar = avatar;
        db.prepare(
          `INSERT INTO users (login, name, avatar_url, github_url)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(login) DO UPDATE SET name=excluded.name, avatar_url=excluded.avatar_url`
        ).run(login, name, avatar, `https://github.com/${login}`);
      } else if (user?.id) {
        // 手机验证码登录
        token.login = user.id;
        token.avatar = user.image ?? "";
        token.name = user.name ?? user.id;
      }
      return token;
    },
    session({ session, token }) {
      if (session.user) {
        session.user.login = (token.login as string) ?? "";
        session.user.avatar = (token.avatar as string) ?? "";
      }
      return session;
    },
  },
});
