import { useCallback, useEffect, useState } from "react";
import { useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type {
  ApplyInput,
  ApplyResponse,
  LocalModelsState,
  PluginConfig,
  rpcContract,
} from "../../server";

export function useLocalModelsState() {
  const rpc = useRpc<typeof rpcContract>();
  const [state, setState] = useState<LocalModelsState | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const next = await rpc.call("state_get", null);
      setState(next);
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
    }
  }, [rpc]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useRealtime("local-models-changed", () => {
    void refresh();
  });

  const applyModels = useCallback(
    async (input: ApplyInput = {}): Promise<ApplyResponse | null> => {
      setBusy(true);
      try {
        const cleanInput = JSON.parse(JSON.stringify(input)) as ApplyInput;
        const res = await rpc.call("models_apply", cleanInput);
        setState(res.state);
        setError(null);
        return res;
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
        return null;
      } finally {
        setBusy(false);
      }
    },
    [rpc],
  );

  const saveConfig = useCallback(
    async (config: PluginConfig): Promise<LocalModelsState | null> => {
      setBusy(true);
      try {
        const cleanConfig = JSON.parse(JSON.stringify(config)) as PluginConfig;
        const next = await rpc.call("config_save", cleanConfig);
        setState(next);
        setError(null);
        return next;
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
        return null;
      } finally {
        setBusy(false);
      }
    },
    [rpc],
  );

  return {
    state,
    loading,
    busy,
    error,
    refresh,
    applyModels,
    saveConfig,
  };
}

export function useOutOfSyncBadge(): { count: number; label: string } | null {
  const rpc = useRpc<typeof rpcContract>();
  const [count, setCount] = useState<number>(0);

  const fetchBadge = useCallback(() => {
    rpc
      .call("state_get", null)
      .then((next) => setCount(next.outOfSyncCount))
      .catch(() => {
        // Ignore transient probe errors for the sidebar badge.
      });
  }, [rpc]);

  useEffect(() => {
    fetchBadge();
  }, [fetchBadge]);

  useRealtime("local-models-changed", fetchBadge);

  return count > 0
    ? {
        count,
        label: `${count} agent config${count === 1 ? "" : "s"} out of sync`,
      }
    : null;
}
