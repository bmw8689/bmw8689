// 五子棋 AI —— Minimax + Alpha-Beta 剪枝 + 棋形打分（纯算法，零成本本地运行）
(function (root) {
  "use strict";
  const N = 15;
  const DIRS = [[1, 0], [0, 1], [1, 1], [1, -1]];

  // 棋形模式表（"1"己方 "0"空 "2"对方/边），分值从高到低
  const PATTERNS = [
    ["11111", 10000000],          // 连五
    ["011110", 1000000],          // 活四
    ["011112", 100000], ["211110", 100000],
    ["10111", 100000], ["11101", 100000], ["11011", 100000], // 冲四/跳四
    ["01110", 50000],             // 活三
    ["010110", 50000], ["011010", 50000],
    ["0100110", 5000], ["0110010", 5000], ["0101010", 5000], // 跳活三
    ["211102", 1000], ["01100", 500], ["00110", 500],        // 眠三
    ["01010", 300], ["010010", 300],                          // 活二
  ];

  function idx(x, y) { return y * N + x; }

  // 假设在 (x,y) 落子 player，四个方向棋形总分
  function shapeScore(board, x, y, p) {
    let total = 0;
    for (const [dx, dy] of DIRS) {
      let s = "";
      for (let k = -5; k <= 5; k++) {
        if (k === 0) { s += "1"; continue; }
        const nx = x + dx * k, ny = y + dy * k;
        if (nx < 0 || ny < 0 || nx >= N || ny >= N) { s += "2"; continue; }
        const v = board[idx(nx, ny)];
        s += v === 0 ? "0" : v === p ? "1" : "2";
      }
      for (const [pat, val] of PATTERNS) {
        if (s.includes(pat)) { total += val; break; }
      }
    }
    return total;
  }

  // 候选点：已有棋子周围 2 格内的空位
  function candidates(board) {
    const set = new Set();
    let has = false;
    for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
      if (!board[idx(x, y)]) continue;
      has = true;
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
        const nx = x + dx, ny = y + dy;
        if (nx >= 0 && ny >= 0 && nx < N && ny < N && !board[idx(nx, ny)]) set.add(idx(nx, ny));
      }
    }
    if (!has) return [idx(7, 7)];
    return [...set];
  }

  // 局面评估：空位威胁总和（己方 - 对方）
  function evaluate(board, p) {
    const o = 3 - p;
    let mine = 0, theirs = 0;
    for (const c of candidates(board)) {
      const x = c % N, y = (c / N) | 0;
      mine += shapeScore(board, x, y, p);
      theirs += shapeScore(board, x, y, o);
    }
    return mine - theirs * 1.1;
  }

  function orderedMoves(board, p, limit) {
    const o = 3 - p;
    return candidates(board)
      .map((c) => {
        const x = c % N, y = (c / N) | 0;
        return { c, s: shapeScore(board, x, y, p) + shapeScore(board, x, y, o) * 0.9 };
      })
      .sort((a, b) => b.s - a.s)
      .slice(0, limit)
      .map((m) => m.c);
  }

  function minimax(board, depth, alpha, beta, p, toMove) {
    const moves = orderedMoves(board, toMove, depth >= 2 ? 8 : 10);
    if (depth === 0) return evaluate(board, p);
    const o = 3 - toMove;
    let best = toMove === p ? -Infinity : Infinity;
    for (const c of moves) {
      const x = c % N, y = (c / N) | 0;
      // 落子即胜/封堵预判已含在棋形分里，深层直接模拟
      board[c] = toMove;
      const v = minimax(board, depth - 1, alpha, beta, p, o);
      board[c] = 0;
      if (toMove === p) {
        best = Math.max(best, v);
        alpha = Math.max(alpha, v);
      } else {
        best = Math.min(best, v);
        beta = Math.min(beta, v);
      }
      if (beta <= alpha) break;
    }
    return best;
  }

  /**
   * 选择落子。board: Int8Array/Array 225，0空 1玩家(黑) 2AI(白)
   * level: 1简单 2普通 3高手
   */
  function bestMove(board, ai, level) {
    const me = ai, opp = 3 - ai;
    const cands = candidates(board);

    // 1. 有连五直接赢
    for (const c of cands) {
      const x = c % N, y = (c / N) | 0;
      if (shapeScore(board, x, y, me) >= 10000000) return c;
    }
    // 2. 对方有连五必须堵（选堵后自己威胁最大的点）
    let block = -1, blockScore = -1;
    for (const c of cands) {
      const x = c % N, y = (c / N) | 0;
      const t = shapeScore(board, x, y, opp);
      if (t >= 10000000 && t > blockScore) { block = c; blockScore = t; }
    }
    if (block >= 0) {
      // 多个必堵点时选自身进攻价值最高的
      let bestC = block, bestS = -1;
      for (const c of cands) {
        const x = c % N, y = (c / N) | 0;
        if (shapeScore(board, x, y, opp) >= 10000000) {
          const s = shapeScore(board, x, y, me);
          if (s > bestS) { bestS = s; bestC = c; }
        }
      }
      return bestC;
    }

    if (level === 1) {
      // 简单：贪心 + 随机扰动
      const scored = cands.map((c) => {
        const x = c % N, y = (c / N) | 0;
        return { c, s: shapeScore(board, x, y, me) + shapeScore(board, x, y, opp) * 0.8 };
      }).sort((a, b) => b.s - a.s);
      const top = scored.slice(0, Math.min(3, scored.length));
      return top[Math.floor(Math.random() * top.length)].c;
    }

    const depth = level === 2 ? 2 : 3;
    let best = -1, bestV = -Infinity;
    for (const c of orderedMoves(board, me, 10)) {
      const x = c % N, y = (c / N) | 0;
      // 自己成活四且对方堵不住 → 直接走
      if (shapeScore(board, x, y, me) >= 1000000) return c;
      board[c] = me;
      const v = minimax(board, depth - 1, -Infinity, Infinity, me, opp);
      board[c] = 0;
      if (v > bestV) { bestV = v; best = c; }
    }
    return best >= 0 ? best : cands[0];
  }

  function winner(board) {
    for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
      const p = board[idx(x, y)];
      if (!p) continue;
      for (const [dx, dy] of DIRS) {
        let n = 1;
        while (true) {
          const nx = x + dx * n, ny = y + dy * n;
          if (nx < 0 || ny < 0 || nx >= N || ny >= N || board[idx(nx, ny)] !== p) break;
          n++;
        }
        if (n >= 5) return p;
      }
    }
    return 0;
  }

  const GomokuAI = { N, bestMove, winner, shapeScore, candidates };
  if (typeof module !== "undefined" && module.exports) module.exports = GomokuAI;
  else root.GomokuAI = GomokuAI;
})(typeof window !== "undefined" ? window : globalThis);
