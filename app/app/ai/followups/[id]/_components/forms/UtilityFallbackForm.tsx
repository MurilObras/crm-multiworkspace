"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useActiveOrg } from "@/hooks/auth/AuthProvider";
import { useT } from "@/hooks/i18n/useT";
import { apiClient } from "@/lib/api/client";
import type { FollowupUtilityCatalog } from "@/lib/channels/followup-template-catalog";

const ENDPOINT = "/api/v1/ai/followup-flows/templates";
const SEM_MODELO = "__nenhum__";

export function useUtilityFallbackCatalog() {
  const orgId = useActiveOrg()?.orgId;
  const queryClient = useQueryClient();
  const queryKey = ["followup-utility-templates", orgId] as const;
  const catalog = useQuery({
    queryKey,
    queryFn: () => apiClient.get<{ data: FollowupUtilityCatalog }>(ENDPOINT),
    select: (result) => result.data,
    enabled: Boolean(orgId),
  });
  const sync = useMutation({
    mutationFn: () => apiClient.post<{ data: FollowupUtilityCatalog }>(ENDPOINT, {}),
    onSuccess: (result) => queryClient.setQueryData(queryKey, result),
  });
  return { catalog, sync };
}

export function UtilityFallbackForm({ catalog, templateId, values, onSelect, onValuesChange, sync }: {
  catalog: FollowupUtilityCatalog;
  templateId: string;
  values: Record<string, string>;
  onSelect: (id: string) => void;
  onValuesChange: (values: Record<string, string>) => void;
  sync: ReturnType<typeof useUtilityFallbackCatalog>["sync"];
}) {
  const t = useT();
  const selected = catalog.templates.find((item) => item.id === templateId);
  return (
    <div className="space-y-2">
      <Label htmlFor="action-utility-fallback">{t("Modelo Utility fora da janela de 24 horas")}</Label>
      <p className="text-xs text-text-muted">
        {t("Dentro da janela sai o texto da etapa. Fora dela, só sai o modelo Utility aprovado.")}
      </p>
      <Select value={templateId || SEM_MODELO}
        onValueChange={(value) => onSelect(value === SEM_MODELO ? "" : value)}>
        <SelectTrigger id="action-utility-fallback">
          <SelectValue placeholder={t("Escolha um modelo")} />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={SEM_MODELO}>{t("Nenhum")}</SelectItem>
          {templateId && !selected && <SelectItem value={templateId} disabled>{t("Modelo indisponível")}</SelectItem>}
          {catalog.templates.map((item) => (
            <SelectItem key={item.id} value={item.id}>{item.name} · {item.channel} · {item.language}</SelectItem>
          ))}
        </SelectContent>
      </Select>
      <Button type="button" variant="outline" size="sm" disabled={sync.isPending} onClick={() => sync.mutate()}>
        {t(sync.isPending ? "Sincronizando modelos…" : "Sincronizar modelos aprovados")}
      </Button>
      {sync.isError && <p className="text-xs text-error-fg">{t("Não foi possível sincronizar os modelos.")}</p>}
      {Boolean(catalog.failed_sync_count) && <p className="text-xs text-error-fg">
        {t("Algumas conexões não puderam sincronizar seus modelos.")}
      </p>}
      {selected?.slots.map((slot, index) => {
        const id = `action-utility-parameter-${index}`;
        return (
          <div key={slot.key} className="space-y-1">
            <Label htmlFor={id}>{slot.label}</Label>
            <Input id={id} value={values[slot.key] ?? ""}
              onChange={(event) => onValuesChange({ ...values, [slot.key]: event.target.value })} />
          </div>
        );
      })}
    </div>
  );
}
