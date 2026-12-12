export interface Task {
  id: number;
  title: string;
  description: string;
  reward_amount: number;
  reward_currency: string;
  deadline: string | null;
  status: string;
  author_login: string;
  accepted_login: string | null;
  created_at: string;
  avatar_url: string | null;
}

export interface Application {
  id: number;
  task_id: number;
  applicant_login: string;
  message: string;
  status: string;
  created_at: string;
  avatar_url: string | null;
}

export const CURRENCY_SYMBOL: Record<string, string> = {
  CNY: "¥",
  USD: "$",
  USDT: "₮",
};

export const STATUS_LABEL: Record<string, string> = {
  open: "招募中",
  in_progress: "进行中",
  completed: "已完成",
  closed: "已关闭",
};
