import { z } from "zod";

import { createAdminClient } from "@/lib/supabase/admin";
import { auctaFluxConnectionSchema, auctaFluxRequest } from "../auctaflux/api";
import { resolveAuctaFluxCredentials } from "../auctaflux/credentials";
import { DeliveryRejectedError } from "../delivery-error";
import { buildComponents, missingSlots } from "../meta/build-components";
import { deriveTemplateContract } from "../meta/template-contract";
import type { ChannelAdapter, ChannelTemplate, ChannelTenantScope } from "../types";

const receiptSchema = z.object({ wamid: z.string().startsWith("wamid.").max(256) });
const templatesPageSchema = z.object({
  data: z.array(z.object({
    name: z.string().min(1),
    language: z.string().min(1),
    status: z.string(),
    category: z.string().nullish(),
    components: z.array(z.unknown()),
    parameter_format: z.string().nullish(),
    rejected_reason: z.string().nullish(),
  })),
  cursors: z.object({ after: z.string().nullish() }).nullish(),
});
type Scope = ChannelTenantScope & { channelSessionId?: string; sessionRef: string };

async function connectedCredentials(input: Scope) {
  const credentials = await resolveAuctaFluxCredentials(createAdminClient(), input).catch(() => {
    throw new DeliveryRejectedError("auctaflux_credentials_lookup_failed", true, true);
  });
  if (!credentials) throw new DeliveryRejectedError("auctaflux_not_configured", false, true);

  const response = await auctaFluxRequest(credentials.workspaceId, credentials.apiKey, "/connection")
    .catch(() => { throw new DeliveryRejectedError("auctaflux_connection_unavailable", true, true); });
  if (response.status === 429 || response.status >= 500) {
    throw new DeliveryRejectedError("auctaflux_connection_unavailable", true, true);
  }
  const state = auctaFluxConnectionSchema.safeParse(await response.json().catch(() => null));
  if (!response.ok || !state.success || state.data.status !== "connected" ||
      state.data.workspace_id !== credentials.workspaceId || state.data.phone_number_id !== input.sessionRef) {
    throw new DeliveryRejectedError("auctaflux_connection_changed", false, true);
  }
  return credentials;
}

async function readTemplates(
  credentials: Awaited<ReturnType<typeof connectedCredentials>>,
  match?: { name: string; language: string },
): Promise<ChannelTemplate[]> {
  const limit = 25;
  const templates: ChannelTemplate[] = [];
  const cursors = new Set<string>();
  const query = new URLSearchParams({ limit: String(limit) });
  while (true) {
    const response = await auctaFluxRequest(credentials.workspaceId, credentials.apiKey, "/templates", undefined, query)
      .catch(() => { throw new DeliveryRejectedError("auctaflux_template_lookup_failed", true, true); });
    if (!response.ok) {
      throw new DeliveryRejectedError("auctaflux_template_lookup_failed", response.status === 429 || response.status >= 500, true);
    }
    const page = templatesPageSchema.safeParse(await response.json().catch(() => null));
    if (!page.success) throw new DeliveryRejectedError("auctaflux_template_lookup_failed", true, true);
    for (const row of page.data.data) {
      if (match && (row.name !== match.name || row.language !== match.language)) continue;
      const template = {
        name: row.name, language: row.language, status: row.status, category: row.category ?? null,
        components: row.components, parameterFormat: row.parameter_format, rejectedReason: row.rejected_reason,
      };
      if (match) return [template];
      templates.push(template);
    }
    if (page.data.data.length < limit || !page.data.cursors?.after) return templates;
    if (cursors.has(page.data.cursors.after)) {
      throw new DeliveryRejectedError("auctaflux_template_lookup_failed", true, true);
    }
    cursors.add(page.data.cursors.after);
    query.set("after", page.data.cursors.after);
  }
}

async function readSendReceipt(response: Response) {
  if (!response.ok) {
    const message = `auctaflux_send_http_${response.status}`;
    if (response.status >= 400 && response.status < 500 && response.status !== 408) {
      throw new DeliveryRejectedError(message, response.status === 429);
    }
    throw new Error(message);
  }
  const receipt = receiptSchema.safeParse(await response.json().catch(() => null));
  if (!receipt.success) throw new Error("auctaflux_send_receipt_missing");
  return { externalId: receipt.data.wamid };
}

export const auctafluxAdapter: ChannelAdapter = {
  provider: "auctaflux",

  resolveRecipient(input) {
    const digits = input.phoneNumber?.replace(/\D/g, "") ?? "";
    return !input.isGroup && /^\d{7,15}$/.test(digits) ? digits : null;
  },

  isConfigured(context) {
    return Boolean(context?.channelSessionId);
  },

  codes: {
    notConfigured: "auctaflux_not_configured",
    sendFailed: "auctaflux_error",
    unknownError: "auctaflux_unknown",
  },

  async send(input) {
    if (input.kind !== "text") {
      throw new DeliveryRejectedError("auctaflux_message_type_not_supported", false, true);
    }
    if (!input.body?.trim() || input.body.length > 4096) {
      throw new DeliveryRejectedError("auctaflux_invalid_message_text", false, true);
    }
    const credentials = await connectedCredentials(input);
    await input.beforeTextTransport?.();
    const response = await auctaFluxRequest(credentials.workspaceId, credentials.apiKey, "/messages", {
      to: input.to,
      text: input.body,
      ...(input.replyToExternalId ? { context_message_id: input.replyToExternalId } : {}),
    });
    return readSendReceipt(response);
  },

  templates: {
    async list(input) {
      return readTemplates(await connectedCredentials(input));
    },
  },

  async sendTemplate(input) {
    const scope = { organizationId: input.organizationId, channelSessionId: input.channelSessionId, sessionRef: input.sessionRef };
    const credentials = await connectedCredentials(scope);
    const [template] = await readTemplates(credentials, input);
    if (!template || template.status !== "APPROVED") {
      throw new DeliveryRejectedError("auctaflux_template_not_approved", false, true);
    }
    if (template.category !== "UTILITY") {
      throw new DeliveryRejectedError("auctaflux_template_not_utility", false, true);
    }
    const contract = deriveTemplateContract({
      name: template.name,
      language: template.language,
      components: template.components as Parameters<typeof deriveTemplateContract>[0]["components"],
      parameter_format: template.parameterFormat ?? undefined,
    });
    if (missingSlots(contract, input.values).length) {
      throw new DeliveryRejectedError("auctaflux_template_missing_values", false, true);
    }
    const components = buildComponents(contract, input.values);
    await input.beforeTemplateTransport?.();
    const response = await auctaFluxRequest(credentials.workspaceId, credentials.apiKey, "/messages/template", {
      to: input.to,
      template_name: input.name,
      language: input.language,
      ...(components.length ? { components } : {}),
    });
    return readSendReceipt(response);
  },

  async checkHealth(input) {
    try {
      const credentials = await resolveAuctaFluxCredentials(createAdminClient(), input, false);
      if (!credentials) return { reachable: false, status: null, detail: "sem_credencial_para_a_sessao" };
      const response = await auctaFluxRequest(credentials.workspaceId, credentials.apiKey, "/connection");
      if (response.status === 401 || response.status === 403) {
        return { reachable: true, status: "FAILED", detail: "credencial_recusada" };
      }
      const parsed = auctaFluxConnectionSchema.safeParse(await response.json().catch(() => null));
      if (!response.ok || !parsed.success || parsed.data.workspace_id !== credentials.workspaceId) {
        return { reachable: false, status: null, detail: "estado_indisponivel" };
      }
      const status = parsed.data.status;
      if (status === "connected" && parsed.data.phone_number_id !== input.sessionRef) {
        return { reachable: true, status: "FAILED", detail: "numero_da_instancia_mudou" };
      }
      return {
        reachable: true,
        status: status === "connected" ? "WORKING" : "FAILED",
        detail: status === "connected" ? null : status,
      };
    } catch {
      return { reachable: false, status: null, detail: "consulta_indisponivel" };
    }
  },
};
