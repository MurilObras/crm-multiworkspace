import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ActionForm } from "@/app/app/ai/followups/[id]/_components/forms/ActionForm";

const id = "32c6f9dd-bdca-4b1e-96a0-14726b1a6ee1";
vi.mock("@/hooks/auth/AuthProvider", () => ({ useActiveOrg: () => ({ orgId: "workshop" }) }));
vi.mock("@/hooks/i18n/useT", () => ({ useT: () => (text: string) => text }));
vi.mock("@/lib/api/client", () => ({
  apiClient: { get: async () => ({ data: { enabled: true, templates: [{
    id, name: "webinario_lembrete_inscricao", language: "pt_BR", channel: "WhatsApp Webinário",
    slots: [{ key: "1", label: "Nome da aula {{1}}" }, { key: "2", label: "Data {{2}}" }],
  }] } }) },
}));

describe("editor do Follow-up da Flux", () => {
  it("edita os campos do Utility e conserva a escolha ao atualizar o texto livre", async () => {
    const onChange = vi.fn();
    render(<QueryClientProvider client={new QueryClient()}>
      <ActionForm config={{ mode: "text", body: "Lembrete", fallback_template_id: id,
        fallback_template_values: { "1": "Planejamento", "2": "10 de dezembro" } }} onChange={onChange} />
    </QueryClientProvider>);
    const date = await screen.findByLabelText("Data {{2}}");
    expect(date).toHaveValue("10 de dezembro");
    fireEvent.change(date, { target: { value: "17 de dezembro" } });
    fireEvent.change(screen.getByLabelText("Texto enviado ao contato"), { target: { value: "Novo lembrete" } });
    expect(onChange).toHaveBeenLastCalledWith({
      mode: "text", body: "Novo lembrete", fallback_template_id: id,
      fallback_template_values: { "1": "Planejamento", "2": "17 de dezembro" },
    });
  });
});
