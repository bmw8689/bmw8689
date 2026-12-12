import Link from "next/link";
import { redirect } from "next/navigation";
import { auth } from "@/auth";
import { createTask } from "@/app/actions";

export const dynamic = "force-dynamic";

export default async function NewTaskPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string }>;
}) {
  const session = await auth();
  if (!session?.user) redirect("/login?next=/tasks/new");
  const { error } = await searchParams;

  return (
    <div className="mx-auto max-w-2xl">
      <h1 className="text-2xl font-bold">发布任务</h1>
      <p className="mt-1 text-sm text-zinc-400">
        描述越清晰、验收标准越明确，越容易找到靠谱的人。
      </p>
      {error && (
        <div className="mt-4 rounded-lg border border-red-500/40 bg-red-500/10 px-4 py-2 text-sm text-red-400">
          请填写任务标题，并设置一个大于 0 的奖金金额。
        </div>
      )}

      <form action={createTask} className="mt-6 space-y-5">
        <div>
          <label className="mb-1.5 block text-sm font-medium">任务标题 *</label>
          <input
            name="title"
            required
            maxLength={120}
            placeholder="例如：帮我修复一个 React 项目的 hydration 报错"
            className="w-full rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 text-sm outline-none focus:border-emerald-500"
          />
        </div>

        <div>
          <label className="mb-1.5 block text-sm font-medium">任务细节说明 *</label>
          <textarea
            name="description"
            required
            rows={8}
            placeholder={"背景、需求、交付物、验收标准、参考资料……\n支持换行书写，越详细越好。"}
            className="w-full rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 text-sm leading-relaxed outline-none focus:border-emerald-500"
          />
        </div>

        <div className="grid grid-cols-2 gap-4">
          <div>
            <label className="mb-1.5 block text-sm font-medium">任务奖金 *</label>
            <div className="flex gap-2">
              <input
                name="reward"
                type="number"
                min="1"
                step="0.01"
                required
                placeholder="500"
                className="w-full rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 text-sm outline-none focus:border-emerald-500"
              />
              <select
                name="currency"
                className="rounded-lg border border-zinc-700 bg-zinc-900 px-2 py-2 text-sm outline-none focus:border-emerald-500"
              >
                <option value="CNY">CNY ¥</option>
                <option value="USD">USD $</option>
                <option value="USDT">USDT</option>
              </select>
            </div>
          </div>
          <div>
            <label className="mb-1.5 block text-sm font-medium">截止日期（可选）</label>
            <input
              name="deadline"
              type="date"
              className="w-full rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 text-sm outline-none focus:border-emerald-500 [color-scheme:dark]"
            />
          </div>
        </div>

        <div className="flex items-center gap-3 pt-2">
          <button className="rounded-lg bg-emerald-500 px-5 py-2.5 text-sm font-semibold text-zinc-950 hover:bg-emerald-400">
            发布任务
          </button>
          <Link href="/" className="text-sm text-zinc-400 hover:text-white">
            取消
          </Link>
        </div>
        <p className="text-xs text-zinc-500">
          平台仅做信息撮合，奖金由任务双方自行结算，请注意甄别、谨防诈骗。
        </p>
      </form>
    </div>
  );
}
