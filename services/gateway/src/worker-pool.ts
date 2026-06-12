// ============================================================
// AACP Gateway - Worker Pool (P10)
//
// 功能:
//   - 控制并发数：最多同时 N 个请求（默认 10）
//   - 超载请求进入 FIFO 队列，等待
//   - 队列也有超时（默认 30s），超时直接拒绝
//
// 设计决策:
//   - MVP 阶段用 in-memory 队列，不用 BullMQ/Redis
//   - 并发控制仅针对 gatewayChat()，不影响健康检查等后台任务
//   - 进程退出时：等待已有任务完成（最多 10s），然后放弃剩余队列
//
// 为什么重要:
//   - 100 个 Agent 同时请求时，不加控制会瞬间对 Provider 发起 100+ 并发
//   - Provider 限流（rate limit）会导致大量 429
//   - Worker Pool 把瞬时并发削成平稳流量
// ============================================================

interface QueuedTask<T> {
  fn: () => Promise<T>;
  resolve: (v: T) => void;
  reject: (e: Error) => void;
  queuedAt: number;
}

class WorkerPool {
  private running = 0;
  private queue: QueuedTask<any>[] = [];
  private _closed = false;

  constructor(
    private concurrency: number,
    private queueTimeoutMs: number = 30_000,
  ) {}

  /**
   * 执行一个任务：
   *   - 有空闲 Worker → 立即执行
   *   - Worker 全忙 → 进入 FIFO 队列
   *   - 队列等待超时 → 抛出错误
   */
  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this._closed) {
      return Promise.reject(new Error("WorkerPool is closed, rejecting new tasks"));
    }

    return new Promise<T>((resolve, reject) => {
      const task: QueuedTask<T> = {
        fn,
        resolve,
        reject,
        queuedAt: Date.now(),
      };

      if (this.running < this.concurrency) {
        this._startTask(task);
      } else {
        // 入队（FIFO）
        this.queue.push(task);
        // 设置队列超时
        const timer = setTimeout(() => {
          // 从队列中移除（可能有多个同一时间的，取第一个匹配的）
          const idx = this.queue.indexOf(task);
          if (idx !== -1) this.queue.splice(idx, 1);
          reject(new Error(`Gateway queue timeout after ${this.queueTimeoutMs}ms (${this.queue.length} pending)`));
        }, this.queueTimeoutMs);
        task.reject = (e: Error) => {
          clearTimeout(timer);
          reject(e);
        };
      }
    });
  }

  private _startTask<T>(task: QueuedTask<T>): void {
    this.running++;
    task.fn()
      .then(task.resolve)
      .catch(task.reject)
      .finally(() => {
        this.running--;
        this._drainQueue();
      });
  }

  private _drainQueue(): void {
    while (this.queue.length > 0 && this.running < this.concurrency) {
      const task = this.queue.shift()!;
      this._startTask(task);
    }
  }

  // --- 运维接口 ---
  get stats() {
    return {
      running: this.running,
      queued: this.queue.length,
      concurrency: this.concurrency,
    };
  }

  /** 标记关闭：新任务拒绝，已有任务继续 */
  close(): void {
    this._closed = true;
  }

  /**
   * 优雅关闭：
   *   - 拒绝新任务
   *   - 等待已有任务（最多 timeoutMs）
   *   - 放弃剩余队列
   */
  async shutdown(timeoutMs: number = 10_000): Promise<void> {
    this._closed = true;

    if (this.running === 0) return;

    const start = Date.now();
    while (this.running > 0 && Date.now() - start < timeoutMs) {
      await new Promise((r) => setTimeout(r, 100));
    }

    // 放弃剩余队列
    for (const task of this.queue) {
      task.reject(new Error("Gateway shutdown: task cancelled"));
    }
    this.queue = [];
  }
}

// 全局唯一实例（单例）
let _pool: WorkerPool | null = null;

export function getWorkerPool(): WorkerPool {
  if (!_pool) {
    _pool = new WorkerPool(
      parseInt(process.env.GATEWAY_CONCURRENCY || "10", 10),
      parseInt(process.env.GATEWAY_QUEUE_TIMEOUT_MS || "30000", 10),
    );
  }
  return _pool;
}

export function getWorkerStats() {
  return getWorkerPool().stats;
}

export function shutdownWorkerPool(timeoutMs?: number) {
  return getWorkerPool().shutdown(timeoutMs);
}
