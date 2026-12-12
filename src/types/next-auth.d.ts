import { DefaultSession } from "next-auth";

declare module "next-auth" {
  interface Session {
    user: {
      login: string;
      avatar: string;
    } & DefaultSession["user"];
  }
}

declare module "next-auth/jwt" {
  interface JWT {
    login?: string;
    avatar?: string;
  }
}
