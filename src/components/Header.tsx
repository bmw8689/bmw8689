import Link from "next/link";
import { auth } from "@/auth";
import { gitHubSignIn, gitHubSignOut } from "@/app/actions";
import { isPhoneLogin, displayName, profileUrl } from "@/lib/format";

export default async function Header() {
  const session = await auth();

  return (
    <header className="sticky top-0 z-10 border-b border-zinc-800 bg-zinc-950/80 backdrop-blur">
      <div className="mx-auto flex h-14 max-w-5xl items-center justify-between px-4">
        <div className="flex items-center gap-6">
          <Link href="/" className="flex items-center gap-2 text-lg font-bold">
            <span className="inline-block h-6 w-6 rounded bg-gradient-to-br from-emerald-400 to-cyan-500" />
            悬赏任务墙
          </Link>
          <nav className="hidden items-center gap-4 text-sm text-zinc-400 sm:flex">
            <Link href="/" className="hover:text-white">
              任务大厅
            </Link>
            <Link href="/tasks/new" className="hover:text-white">
              发布任务
            </Link>
          </nav>
        </div>
        <div className="flex items-center gap-3">
          {session?.user ? (
            <>
              <Link
                href={profileUrl(session.user.login) ?? "/"}
                target={isPhoneLogin(session.user.login) ? undefined : "_blank"}
                className="flex items-center gap-2 text-sm text-zinc-300 hover:text-white"
              >
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={session.user.avatar}
                  alt=""
                  className="h-7 w-7 rounded-full border border-zinc-700"
                />
                {displayName(session.user.login)}
              </Link>
              <form action={gitHubSignOut}>
                <button className="rounded-md border border-zinc-700 px-3 py-1.5 text-sm text-zinc-400 hover:text-white">
                  退出
                </button>
              </form>
            </>
          ) : (
            <form action={gitHubSignIn}>
              <button className="flex items-center gap-2 rounded-md bg-white px-3 py-1.5 text-sm font-medium text-zinc-900 hover:bg-zinc-200">
                <svg viewBox="0 0 16 16" className="h-4 w-4 fill-current">
                  <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z" />
                </svg>
                GitHub 登录
              </button>
            </form>
          )}
        </div>
      </div>
    </header>
  );
}
