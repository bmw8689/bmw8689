import Link from "next/link";
import { notFound } from "next/navigation";
import db from "@/lib/db";
import { auth } from "@/auth";
import { acceptApplication, applyTask, setTaskStatus } from "@/app/actions";
import { type Task, type Application, CURRENCY_SYMBOL, STATUS_LABEL, displayName, profileUrl } from "@/lib/format";

export const dynamic = "force-dynamic";

export default async function TaskDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const session = await auth();

  const task = db
    .prepare(
      `SELECT t.*, u.avatar_url FROM tasks t
       LEFT JOIN users u ON u.login = t.author_login WHERE t.id = ?`
    )
    .get(Number(id)) as Task | undefined;
  if (!task) notFound();

  const applications = db
    .prepare(
      `SELECT a.*, u.avatar_url FROM applications a
       LEFT JOIN users u ON u.login = a.applicant_login
       WHERE a.task_id = ? ORDER BY a.created_at DESC`
    )
    .all(task.id) as Application[];

  const isAuthor = session?.user?.login === task.author_login;
  const myApplication = applications.find((a) => a.applicant_login === session?.user?.login);
  const canApply =
    session?.user && !isAuthor && (task.status === "open" || task.status === "in_progress");

  return (
    <div className="mx-auto max-w-3xl">
      <Link href="/" className="text-sm text-zinc-500 hover:text-white">
        ← 返回任务大厅
      </Link>

      <article className="mt-4 rounded-2xl border border-zinc-800 bg-zinc-900/60 p-6">
        <div className="flex items-start justify-between gap-6">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span
                className={`rounded-full px-2 py-0.5 text-xs ${
                  task.status === "open"
                    ? "bg-emerald-500/10 text-emerald-400"
                    : task.status === "in_progress"
                      ? "bg-amber-500/10 text-amber-400"
                      : "bg-zinc-700/40 text-zinc-400"
                }`}
              >
                {STATUS_LABEL[task.status]}
              </span>
              <span className="text-xs text-zinc-500">发布于 {task.created_at.slice(0, 16)}</span>
              {task.deadline && (
                <span className="text-xs text-zinc-500">截止 {task.deadline}</span>
              )}
            </div>
            <h1 className="mt-2 text-2xl font-bold">{task.title}</h1>
          </div>
          <div className="shrink-0 rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-4 py-3 text-center">
            <div className="text-2xl font-bold text-emerald-400">
              {CURRENCY_SYMBOL[task.reward_currency] ?? ""}
              {task.reward_amount}
            </div>
            <div className="text-xs text-emerald-500/80">任务奖金 · {task.reward_currency}</div>
          </div>
        </div>

        <div className="mt-4 flex items-center gap-2 text-sm text-zinc-400">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={task.avatar_url ?? ""} alt="" className="h-6 w-6 rounded-full" />
          <a
            href={profileUrl(task.author_login) ?? "#"}
            target={profileUrl(task.author_login) ? "_blank" : undefined}
            className="hover:text-white"
          >
            {displayName(task.author_login)}
          </a>
          <span className="text-xs">发布者</span>
          {task.accepted_login && (
            <>
              <span className="text-xs text-zinc-600">→ 认领人</span>
              <a
                href={profileUrl(task.accepted_login) ?? "#"}
                target={profileUrl(task.accepted_login) ? "_blank" : undefined}
                className="text-emerald-400 hover:underline"
              >
                {displayName(task.accepted_login)}
              </a>
            </>
          )}
        </div>

        <div className="mt-5 whitespace-pre-wrap border-t border-zinc-800 pt-5 text-sm leading-relaxed text-zinc-300">
          {task.description || "（发布者未填写更多细节）"}
        </div>

        {isAuthor && (
          <div className="mt-5 flex flex-wrap gap-2 border-t border-zinc-800 pt-4">
            {task.status !== "completed" && (
              <form action={setTaskStatus.bind(null, task.id, "completed")}>
                <button className="rounded-lg bg-emerald-500 px-3 py-1.5 text-xs font-semibold text-zinc-950 hover:bg-emerald-400">
                  标记已完成
                </button>
              </form>
            )}
            {task.status !== "closed" && (
              <form action={setTaskStatus.bind(null, task.id, "closed")}>
                <button className="rounded-lg border border-zinc-700 px-3 py-1.5 text-xs text-zinc-400 hover:text-white">
                  关闭任务
                </button>
              </form>
            )}
            {task.status === "closed" && (
              <form action={setTaskStatus.bind(null, task.id, "open")}>
                <button className="rounded-lg border border-zinc-700 px-3 py-1.5 text-xs text-zinc-400 hover:text-white">
                  重新开放
                </button>
              </form>
            )}
          </div>
        )}
      </article>

      <section className="mt-6">
        <h2 className="text-lg font-semibold">
          报名认领 <span className="text-sm font-normal text-zinc-500">({applications.length})</span>
        </h2>

        {canApply && !myApplication && (
          <form
            action={applyTask.bind(null, task.id)}
            className="mt-3 rounded-xl border border-zinc-800 bg-zinc-900/60 p-4"
          >
            <label className="mb-1.5 block text-sm font-medium">自我介绍 / 接单说明</label>
            <textarea
              name="message"
              rows={3}
              placeholder="说说你为什么能完成这个任务、类似经验、预计交付时间…"
              className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm outline-none focus:border-emerald-500"
            />
            <button className="mt-2 rounded-lg bg-emerald-500 px-4 py-2 text-sm font-semibold text-zinc-950 hover:bg-emerald-400">
              我要报名
            </button>
          </form>
        )}
        {canApply && myApplication && (
          <div className="mt-3 rounded-xl border border-zinc-800 bg-zinc-900/60 p-4 text-sm text-zinc-400">
            你已报名
            {myApplication.status === "accepted" && (
              <span className="ml-1 rounded-full bg-emerald-500/10 px-2 py-0.5 text-xs text-emerald-400">
                已被选中
              </span>
            )}
            {myApplication.status === "rejected" && (
              <span className="ml-1 rounded-full bg-zinc-700/40 px-2 py-0.5 text-xs text-zinc-500">
                未选中
              </span>
            )}
            ，等待发布者处理。
          </div>
        )}
        {!session?.user && (
          <p className="mt-3 text-sm text-zinc-500">
            <Link href="/login" className="text-emerald-400 hover:underline">
              GitHub 登录
            </Link>{" "}
            后即可报名认领任务。
          </p>
        )}

        <ul className="mt-3 space-y-3">
          {applications.map((app) => (
            <li
              key={app.id}
              className="rounded-xl border border-zinc-800 bg-zinc-900/40 p-4 text-sm"
            >
              <div className="flex items-center gap-2">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={app.avatar_url ?? ""} alt="" className="h-6 w-6 rounded-full" />
                <a
                  href={profileUrl(app.applicant_login) ?? "#"}
                  target={profileUrl(app.applicant_login) ? "_blank" : undefined}
                  className="font-medium hover:text-emerald-400"
                >
                  {displayName(app.applicant_login)}
                </a>
                <span className="text-xs text-zinc-500">{app.created_at.slice(0, 16)}</span>
                {app.status === "accepted" && (
                  <span className="rounded-full bg-emerald-500/10 px-2 py-0.5 text-xs text-emerald-400">
                    已选中
                  </span>
                )}
                {app.status === "rejected" && (
                  <span className="rounded-full bg-zinc-700/40 px-2 py-0.5 text-xs text-zinc-500">
                    未选中
                  </span>
                )}
                {isAuthor && app.status !== "accepted" && task.status !== "closed" && (
                  <form
                    action={acceptApplication.bind(null, task.id, app.applicant_login)}
                    className="ml-auto"
                  >
                    <button className="rounded-lg bg-emerald-500 px-3 py-1 text-xs font-semibold text-zinc-950 hover:bg-emerald-400">
                      选 TA 接单
                    </button>
                  </form>
                )}
              </div>
              {app.message && (
                <p className="mt-2 whitespace-pre-wrap text-zinc-400">{app.message}</p>
              )}
            </li>
          ))}
          {applications.length === 0 && (
            <li className="rounded-xl border border-dashed border-zinc-800 p-8 text-center text-sm text-zinc-500">
              还没有人报名
            </li>
          )}
        </ul>
      </section>
    </div>
  );
}
