import { useRef } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

export interface ArchiveState {
  archived: string[];
  hidden: string[];
  /** 账户 ID 到用户别名；未设置的账户沿用上游名称。 */
  aliases: Record<string, string>;
  /** 账户 ID 到用户指定的套餐；旧版服务端没有该字段。 */
  plans?: Record<string, string>;
  /** 本地标记为共享的账户 ID 列表；旧版服务端没有该字段。 */
  shared?: string[];
  /** 服务端统一保存的账户展示顺序；旧版服务端没有该字段。 */
  order?: string[];
  /** 服务端统一保存的按平台分组偏好；null 表示服务端尚未显式设置。 */
  grouping?: boolean | null;
  writable: boolean;
}

export type ArchiveMutationInput =
  | { id: string; archived: boolean }
  | { id: string; hidden: true }
  | { id: string; alias: string | null }
  | { id: string; plan: string | null }
  | { id: string; shared: boolean }
  | { order: string[] }
  | { grouping: boolean };

const key = ["account-archive"];

/** 归档状态由本地服务保存，只有写入成功才更新页面，失败保留原列表。 */
export function useAccountArchive() {
  const client = useQueryClient();
  const queueRef = useRef<Promise<unknown>>(Promise.resolve());
  const seqRef = useRef(0);
  const query = useQuery<ArchiveState>({
    queryKey: key,
    queryFn: async () => {
      // 演示账本不对应服务端账户，保留只读菜单而不读取真实账户偏好。
      if (import.meta.env.VITE_METERLEAF_DEMO === "true")
        return {
          archived: [],
          hidden: [],
          aliases: {},
          shared: [],
          order: [],
          grouping: null,
          writable: false,
        };
      const response = await fetch("/api/accounts/archive");
      if (!response.ok) throw new Error("账户归档状态读取失败");
      return response.json();
    },
    staleTime: 15000,
  });
  const mutation = useMutation<
    ArchiveState,
    Error,
    ArchiveMutationInput,
    { seq: number }
  >({
    onMutate: () => ({ seq: ++seqRef.current }),
    mutationFn: async (value) => {
      // 串行提交全部偏好写请求，避免连续排序或开关分组时响应乱序覆盖新状态。
      const run = queueRef.current
        .catch(() => undefined)
        .then(async () => {
          const response = await fetch("/api/accounts/archive", {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(value),
          });
          if (!response.ok) throw new Error("账户操作失败，请重试");
          return response.json() as Promise<ArchiveState>;
        });
      queueRef.current = run;
      return run;
    },
    onSuccess: (state, value, context) => {
      if (!context || context.seq === seqRef.current) {
        client.setQueryData(key, state);
      }
      // 套餐与共享标记会改变报表里的徽标、估值与额度摘要，立即重新读取，不等下一次版本轮询。
      if ("plan" in value || "shared" in value)
        void client.invalidateQueries({ queryKey: ["ledger"] });
    },
  });
  return { ...query, mutation };
}
