import Link from "next/link";
import { type Task, CURRENCY_SYMBOL, STATUS_LABEL, displayName } from "@/lib/format";

export default function TaskCard({ task, applicants }: { task: Task; applicants: number }) {
  return (
    <Link
      href={`/tasks/${task.id}`}
      className="block rounded-xl border border-zinc-800 bg-zinc-900/60 p-5 transition hover:border-zinc-600"
    >
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <h3 className="truncate text-base font-semibold">{task.title}</h3>
          <p className="mt-1 line-clamp-2 text-sm text-zinc-400">{task.description}</p>
        </div>
        <div className="shrink-0 text-right">
          <div className="text-lg font-bold text-emerald-400">
            {CURRENCY_SYMBOL[task.reward_currency] ?? ""}
            {task.reward_amount}
          </div>
          <div className="text-xs text-zinc-500">悬赏奖金</div>
        </div>
      </div>
      <div className="mt-4 flex flex-wrap items-center gap-3 text-xs text-zinc-500">
        <span
          className={`rounded-full px-2 py-0.5 ${
            task.status === "open"
              ? "bg-emerald-500/10 text-emerald-400"
              : task.status === "in_progress"
                ? "bg-amber-500/10 text-amber-400"
                : "bg-zinc-700/40 text-zinc-400"
          }`}
        >
          {STATUS_LABEL[task.status]}
        </span>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={task.avatar_url ?? ""} alt="" className="h-5 w-5 rounded-full" />
        <span>{displayName(task.author_login)}</span>
        <span>· {task.created_at.slice(0, 10)}</span>
        {task.deadline && <span>· 截止 {task.deadline}</span>}
        <span className="ml-auto">{applicants} 人报名</span>
      </div>
    </Link>
  );
}
