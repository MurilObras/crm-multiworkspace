import { z } from "zod";

import { createAdminClient } from "@/lib/supabase/admin";
import { auctaFluxConnectionSchema, auctaFluxRequest } from "../auctaflux/api";
import { resolveAuctaFluxCredentials } from "../auctaflux/credentials";
import { DeliveryRejectedError } from "../delivery-error";
import type { ChannelAdapter } from "../types";

const receiptSchema = z.object({ wamid: z.string().startsWith("wamid.").max(256) });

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
    const credentials = await resolveAuctaFluxCredentials(createAdminClient(), input).catch(() => {
      throw new DeliveryRejectedError("auctaflux_credentials_lookup_failed", true, true);
    });
    if (!credentials) throw new DeliveryRejectedError("auctaflux_not_configured", false, true);

    const connection = await auctaFluxRequest(credentials.workspaceId, credentials.apiKey, "/connection")
      .catch(() => { throw new DeliveryRejectedError("auctaflux_connection_unavailable", true, true); });
    const connected = auctaFluxConnectionSchema.safeParse(await connection.json().catch(() => null));
    if (connection.status === 429 || connection.status >= 500) {
      throw new DeliveryRejectedError("auctaflux_connection_unavailable", true, true);
    }
    if (!connection.ok || !connected.success || connected.data.status !== "connected" ||
        connected.data.workspace_id !== credentials.workspaceId ||
        connected.data.phone_number_id !== input.sessionRef) {
      throw new DeliveryRejectedError("auctaflux_connection_changed", false, true);
    }

    const response = await auctaFluxRequest(credentials.workspaceId, credentials.apiKey, "/messages", {
      to: input.to,
      text: input.body,
      ...(input.replyToExternalId ? { context_message_id: input.replyToExternalId } : {}),
    });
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
