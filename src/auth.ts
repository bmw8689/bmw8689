import NextAuth from "next-auth";
import GitHub from "next-auth/providers/github";
import db from "@/lib/db";

export const { handlers, auth, signIn, signOut } = NextAuth({
  providers: [GitHub],
  session: { strategy: "jwt" },
  pages: { signIn: "/login" },
  callbacks: {
    jwt({ token, profile }) {
      if (profile) {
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
