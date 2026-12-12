import Link from "next/link";
import db from "@/lib/db";
import { type Task } from "@/lib/format";
import TaskCard from "@/components/TaskCard";

export const dynamic = "force-dynamic";

export default async function Home({
  searchParams,
}: {
  searchParams: Promise<{ status?: string }>;
}) {
  const { status } = await searchParams;
  const active = status ?? "all";
    const where =
      active === "open" || active === "in_progress" || active === "completed"
        ? "WHERE t.status = ?"
        : "";
    const tasks = db
      .prepare(
        `SELECT t.*, u.avatar_url FROM tasks t
         LEFT JOIN users u ON u.login = t.author_login
         ${where}
         ORDER BY t.created_at DESC LIMIT 100`
      )
      .all(...(where ? [active] : [])) as Task[];

    const counts = db
      .prepare(
        `SELECT (SELECT COUNT(*) FROM tasks) total,
                (SELECT COUNT(*) FROM tasks WHERE status='open') open,
                (SELECT COALESCE(SUM(reward_amount),0) FROM tasks WHERE status!='closed') pool`
      )
      .get() as { total: number; open: number; pool: number };

    const tabs = [
      { key: "all", label: "全部" },
      { key: "open", label: "招募中" },
      { key: "in_progress", label: "进行中" },
      { key: "completed", label: "已完成" },
    ];

    return (
      <div>
        <section className="mb-8 rounded-2xl border border-zinc-800 bg-gradient-to-br from-zinc-900 to-zinc-950 p-8">
          <h1 className="text-2xl font-bold sm:text-3xl">
            发布你的任务，<span className="text-emerald-400">全网高手来帮你</span>
          </h1>
          <p className="mt-2 max-w-xl text-sm text-zinc-400">
            用 GitHub 账号或手机号验证码登录，写清楚任务细节和奖金，等待网友报名认领；也可以去帮别人完成任务赚取奖金。
          </p>
          <div className="mt-4 flex gap-3">
            <Link
              href="/tasks/new"
              className="rounded-lg bg-emerald-500 px-4 py-2 text-sm font-semibold text-zinc-950 hover:bg-emerald-400"
            >
              发布任务
            </Link>
            <Link
              href="/?status=open"
              className="rounded-lg border border-zinc-700 px-4 py-2 text-sm hover:border-zinc-500"
            >
              赚奖金
            </Link>
          </div>
          <div className="mt-6 flex gap-8 text-sm">
            <div>
              <div className="text-xl font-bold">{counts.total}</div>
              <div className="text-zinc-500">累计任务</div>
            </div>
            <div>
              <div className="text-xl font-bold text-emerald-400">{counts.open}</div>
              <div className="text-zinc-500">招募中</div>
            </div>
            <div>
              <div className="text-xl font-bold">{Math.round(counts.pool)}</div>
              <div className="text-zinc-500">在途奖金</div>
            </div>
          </div>
        </section>

        <div className="mb-4 flex gap-2">
          {tabs.map((t) => (
            <Link
              key={t.key}
              href={t.key === "all" ? "/" : `/?status=${t.key}`}
              className={`rounded-full px-4 py-1.5 text-sm ${
                active === t.key
                  ? "bg-zinc-100 font-semibold text-zinc-900"
                  : "border border-zinc-800 text-zinc-400 hover:text-white"
              }`}
            >
              {t.label}
            </Link>
          ))}
        </div>

        {tasks.length === 0 ? (
          <div className="rounded-xl border border-dashed border-zinc-800 p-12 text-center text-zinc-500">
            还没有任务，<Link href="/tasks/new" className="text-emerald-400 hover:underline">发布第一个</Link>
          </div>
        ) : (
          <div className="grid gap-4">
            {tasks.map((task) => {
              const n = db
                .prepare("SELECT COUNT(*) c FROM applications WHERE task_id = ? AND status != 'rejected'")
                .get(task.id) as { c: number };
              return <TaskCard key={task.id} task={task} applicants={n.c} />;
            })}
          </div>
        )}
      </div>
    );
}
