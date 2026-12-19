// ============================================================
// functions/src/index.ts — Cloud Functions Firebase v2
// Barbearia Novo Jeito — Automação WhatsApp Business API
// ============================================================

import { onDocumentCreated, onDocumentUpdated } from "firebase-functions/v2/firestore";
import { onSchedule } from "firebase-functions/v2/scheduler";
import { onRequest } from "firebase-functions/v2/https";
import { defineSecret } from "firebase-functions/params";
import { setGlobalOptions } from "firebase-functions/v2";
import * as admin from "firebase-admin";

admin.initializeApp();
const db = admin.firestore();

// ── Secrets (Firebase Secret Manager) ────────────────────────
const SECRET_PHONE_ID    = defineSecret("PHONE_NUMBER_ID");
const SECRET_TOKEN       = defineSecret("ACCESS_TOKEN");
const SECRET_VERIFY      = defineSecret("WHATSAPP_VERIFY_TOKEN");
// Chave da API do Asaas: guardada só no Secret Manager (antes ficava no config público).
const SECRET_ASAAS       = defineSecret("ASAAS_API_KEY");

// Região padrão para todas as funções
setGlobalOptions({ region: "us-central1" });

const APP_URL = "https://novojeitobarbearia.pages.dev";

// ─────────────────────────────────────────────────────────────
// TEMPLATES — nomes exatos cadastrados no WhatsApp Manager
// ─────────────────────────────────────────────────────────────
const T = {
  confirmacao:       "confirmacao_agendamento",
  lembrete24h:       "lembrete_24h",
  lembrete1h:        "lembrete_1h",
  posAtendimento:    "pos_atendimento_v3",
  vip3dias:          "aviso_vencimento_3dia",
  vip1dia:           "aviso_vencimento_1dia",
  vipAtivado:        "ativacao_plano_vip_3",
  clienteInativo:    "aviso_cliente_inativo",
  novoAgendBarbeiro: "novo_agendamento_barbeiro",
  agendaDiaria:      "agenda_diaria_barbeiro_v3",
  // ── Módulos de Automação ──────────────────────────────────
  horarioVago:       "aviso_horario_vago_2",
  promoDiaFraco:     "aviso_promocao",
  aniversario:       "aviso_aniversario_2",
  manutencaoCorte:   "aviso_manutencao_corte",
};

// ─────────────────────────────────────────────────────────────
// HELPER — formata YYYY-MM-DD → DD/MM/YYYY
// ─────────────────────────────────────────────────────────────
function fmt(dateStr: string): string {
  if (!dateStr) return "";
  const [y, m, d] = dateStr.split("-");
  return `${d}/${m}/${y}`;
}

// ─────────────────────────────────────────────────────────────
// HELPER — envia mensagem via Meta WhatsApp Cloud API
// ─────────────────────────────────────────────────────────────
async function send(
  toPhone: string,
  template: string,
  params: { name: string; value: string }[]
): Promise<boolean> {
  const phoneId = SECRET_PHONE_ID.value();
  const token   = SECRET_TOKEN.value();

  if (!phoneId || !token) {
    console.warn("⚠️  PHONE_NUMBER_ID ou ACCESS_TOKEN não configurados no Cloud Run.");
    return false;
  }

  const cleaned = toPhone.replace(/\D/g, "");
  const number  = cleaned.startsWith("55") ? cleaned : `55${cleaned}`;

  try {
    const res = await fetch(
      `https://graph.facebook.com/v20.0/${phoneId}/messages`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          messaging_product: "whatsapp",
          to: number,
          type: "template",
          template: {
            name: template,
            language: { code: "pt_BR" },
            components: [{
              type: "body",
              parameters: params.map(({ name, value }) => ({ type: "text", parameter_name: name, text: value })),
            }],
          },
        }),
      }
    );

    const result = await res.json() as any;

    if (!res.ok) {
      console.error(`❌ Erro [${template}] → ${number}:`, JSON.stringify(result?.error || result));
      return false;
    } else {
      // Loga resposta completa da Meta para diagnóstico
      const wamid = result?.messages?.[0]?.id || 'sem_id';
      const msgStatus = result?.messages?.[0]?.message_status || 'sem_status';
      console.log(`✅ Enviado [${template}] → ${number} | wamid: ${wamid} | status: ${msgStatus} | resposta Meta: ${JSON.stringify(result)}`);
      return true;
    }
  } catch (err) {
    console.error(`❌ Exceção [${template}] → ${number}:`, err);
    return false;
  }
}

// ─────────────────────────────────────────────────────────────
// TRIGGER 1 — Novo agendamento criado
// → Confirmação para CLIENTE
// → Aviso para BARBEIRO
// ─────────────────────────────────────────────────────────────
export const onAppointmentCreated = onDocumentCreated(
  "appointments/{id}",
  async (event) => {
    const a = event.data?.data();
    if (!a || a.status === "CANCELADO") return;

    // 1. Confirmação para o cliente
    if (a.clientPhone) {
      await send(a.clientPhone, T.confirmacao, [
        { name: "cliente_nome", value: a.clientName       || "Cliente"  },
        { name: "servico",      value: a.serviceName      || "Serviço"  },
        { name: "barbeiro",     value: a.professionalName || "Barbeiro" },
        { name: "data",         value: fmt(a.date) },
        { name: "horario",      value: a.startTime        || ""         },
      ]);
    }

    // 2. Aviso para o barbeiro
    if (a.professionalId) {
      const profDoc = await db.collection("professionals").doc(a.professionalId).get();
      const prof    = profDoc.data();
      if (prof?.phone) {
        await send(prof.phone, T.novoAgendBarbeiro, [
          { name: "barbeiro_nome", value: prof.name          || "Barbeiro" },
          { name: "cliente_nome",  value: a.clientName       || "Cliente"  },
          { name: "servico",       value: a.serviceName      || "Serviço"  },
          { name: "horario",       value: a.startTime        || ""         },
          { name: "data",          value: fmt(a.date) },
        ]);
      }
    }
  }
);

// ─────────────────────────────────────────────────────────────
// TRIGGER 2 — Agendamento concluído → pós-atendimento
// ─────────────────────────────────────────────────────────────
export const onAppointmentCompleted = onDocumentUpdated(
  "appointments/{id}",
  async (event) => {
    const before = event.data?.before.data();
    const after  = event.data?.after.data();

    if (!before || !after) return;
    if (before.status === "CONCLUIDO_PAGO") return;
    if (after.status  !== "CONCLUIDO_PAGO") return;
    if (!after.clientPhone) return;
    // Só envia pós-atendimento quando o barbeiro clica em Concluir (não quando cliente paga online)
    if (!after.completedByBarber) return;

    await send(after.clientPhone, T.posAtendimento, [
      { name: "cliente_nome",   value: after.clientName       || "Cliente"  },
      { name: "link_avaliacao", value: APP_URL                              },
      { name: "servico",        value: after.serviceName      || "Serviço"  },
      { name: "barbeiro",       value: after.professionalName || "Barbeiro" },
    ]);
  }
);


// ─────────────────────────────────────────────────────────────
// TRIGGER 3 — Nova assinatura VIP ativada
// ─────────────────────────────────────────────────────────────
export const onSubscriptionCreated = onDocumentCreated(
  "subscriptions/{id}",
  async (event) => {
    const sub = event.data?.data();
    if (!sub || sub.status !== "ATIVA") return;

    const cDoc = await db.collection("clients").doc(sub.clientId).get();
    const cli  = cDoc.data();
    if (!cli?.phone) return;

    await send(cli.phone, T.vipAtivado, [
      { name: "cliente_nome",    value: sub.clientName     || cli.name },
      { name: "plano",           value: sub.planName       || "VIP"    },
      { name: "data_vencimento", value: fmt(sub.endDate.split("T")[0]) },
    ]);
  }
);

// ─────────────────────────────────────────────────────────────
// SCHEDULED 1 — Lembrete 24h antes (todo dia às 10:00)
// ─────────────────────────────────────────────────────────────
const sendReminders24h = (
  async () => {
    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    const dateStr = tomorrow.toISOString().split("T")[0];

    const snap = await db
      .collection("appointments")
      .where("date",   "==", dateStr)
      .where("status", "in", ["PENDENTE", "AGENDADO"])
      .get();

    console.log(`📅 Lembretes 24h: ${snap.size} agendamentos para ${dateStr}`);

    for (const doc of snap.docs) {
      const a = doc.data();
      if (!a.clientPhone) continue;
      await send(a.clientPhone, T.lembrete24h, [
        { name: "cliente_nome", value: a.clientName       || "Cliente"  },
        { name: "servico",      value: a.serviceName      || "Serviço"  },
        { name: "barbeiro",     value: a.professionalName || "Barbeiro" },
        { name: "horario",      value: a.startTime        || ""         },
      ]);
    }
  }
);

// ─────────────────────────────────────────────────────────────
// SCHEDULED 2 — Lembrete 1h antes (toda hora em ponto)
// Usa flag wppLembrete1hSent no agendamento para não repetir
// ─────────────────────────────────────────────────────────────
const sendReminders1h = (
  async () => {
    const now      = new Date();
    const todayStr = now.toISOString().split("T")[0];
    const oneHour  = new Date(now.getTime() + 60 * 60 * 1000);
    const target   = `${String(oneHour.getHours()).padStart(2, "0")}:00`;

    const snap = await db
      .collection("appointments")
      .where("date",               "==", todayStr)
      .where("startTime",          "==", target)
      .where("status",             "in", ["PENDENTE", "AGENDADO"])
      .where("wppLembrete1hSent",  "==", false)
      .get();

    console.log(`⏰ Lembretes 1h: ${snap.size} agendamentos para ${target}`);

    for (const doc of snap.docs) {
      const a = doc.data();
      if (!a.clientPhone) continue;

      const ok = await send(a.clientPhone, T.lembrete1h, [
        { name: "cliente_nome", value: a.clientName       || "Cliente"  },
        { name: "servico",      value: a.serviceName      || "Serviço"  },
        { name: "barbeiro",     value: a.professionalName || "Barbeiro" },
        { name: "horario",      value: a.startTime        || ""         },
      ]);

      // Marca como enviado para não repetir
      if (ok !== false) {
        await doc.ref.update({ wppLembrete1hSent: true });
      }
    }
  }
);

// ─────────────────────────────────────────────────────────────
// SCHEDULED 3 — Agenda diária para cada barbeiro (07:00)
// ─────────────────────────────────────────────────────────────
const sendDailyAgenda = (
  async () => {
    const todayStr       = new Date().toISOString().split("T")[0];
    const todayFormatted = fmt(todayStr);

    const profsSnap = await db.collection("professionals").get();
    const profs     = profsSnap.docs.map((d) => ({ id: d.id, ...d.data() })) as any[];
    const comWhats  = profs.filter((p) => p.phone);

    if (comWhats.length === 0) {
      console.log("⚠️  Nenhum barbeiro com WhatsApp cadastrado.");
      return;
    }

    const apptsSnap = await db
      .collection("appointments")
      .where("date",   "==", todayStr)
      .where("status", "in", ["PENDENTE", "AGENDADO"])
      .get();

    const appts = apptsSnap.docs
      .map((d) => d.data())
      .sort((a, b) => a.startTime.localeCompare(b.startTime));

    console.log(`💈 Agenda diária: ${comWhats.length} barbeiros, ${appts.length} agendamentos`);

    for (const prof of comWhats) {
      const meus = appts.filter((a) => a.professionalId === prof.id);

      if (meus.length === 0) {
        console.log(`😴 ${prof.name}: sem agendamentos hoje`);
        continue;
      }

      const resumo = meus
        .map((a) => `🕐 ${a.startTime} ${a.clientName} - ${a.serviceName}`)
        .join("  |  ");

      await send(prof.phone, T.agendaDiaria, [
        { name: "barbeiro_nome",      value: prof.name },
        { name: "data",               value: todayFormatted },
        { name: "agenda_resumo",      value: resumo },
        { name: "total_agendamentos", value: String(meus.length) },
      ]);
    }
  }
);

// ─────────────────────────────────────────────────────────────
// SCHEDULED 4 — VIP vencendo em 3 dias (todo dia às 09:00)
// ─────────────────────────────────────────────────────────────
const sendVipExpiry3days = (
  async () => {
    const d3 = new Date();
    d3.setDate(d3.getDate() + 3);
    const target = d3.toISOString().split("T")[0];

    const snap = await db
      .collection("subscriptions")
      .where("endDate", "==", target)
      .where("status",  "==", "ATIVA")
      .get();

    console.log(`👑 VIP 3 dias: ${snap.size} assinaturas vencem em ${target}`);

    for (const doc of snap.docs) {
      const sub  = doc.data();
      const cDoc = await db.collection("clients").doc(sub.clientId).get();
      const cli  = cDoc.data();
      if (!cli?.phone) continue;

      await send(cli.phone, T.vip3dias, [
        { name: "cliente_nome",    value: sub.clientName || cli.name },
        { name: "data_vencimento", value: fmt(sub.endDate) },
        { name: "link_renovacao",  value: APP_URL },
      ]);
    }
  }
);

// ─────────────────────────────────────────────────────────────
// SCHEDULED 5 — VIP vencendo em 1 dia (todo dia às 09:05)
// ─────────────────────────────────────────────────────────────
const sendVipExpiry1day = (
  async () => {
    const d1 = new Date();
    d1.setDate(d1.getDate() + 1);
    const target = d1.toISOString().split("T")[0];

    const snap = await db
      .collection("subscriptions")
      .where("endDate", "==", target)
      .where("status",  "==", "ATIVA")
      .get();

    console.log(`👑 VIP 1 dia: ${snap.size} assinaturas vencem em ${target}`);

    for (const doc of snap.docs) {
      const sub  = doc.data();
      const cDoc = await db.collection("clients").doc(sub.clientId).get();
      const cli  = cDoc.data();
      if (!cli?.phone) continue;

      await send(cli.phone, T.vip1dia, [
        { name: "cliente_nome",    value: sub.clientName || cli.name },
        { name: "data_vencimento", value: fmt(sub.endDate) },
        { name: "link_renovacao",  value: APP_URL },
      ]);
    }
  }
);

// ─────────────────────────────────────────────────────────────
// SCHEDULED 6 — Clientes inativos 30+ dias (toda segunda 09:10)
// ─────────────────────────────────────────────────────────────
const sendInactiveClients = (
  async () => {
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - 30);
    const cutoffStr = cutoff.toISOString().split("T")[0];

    const snap = await db
      .collection("clients")
      .where("lastVisit", "<=", cutoffStr)
      .get();

    console.log(`😴 Inativos: ${snap.size} clientes sem visita desde ${cutoffStr}`);

    for (const doc of snap.docs) {
      const cli = doc.data();
      if (!cli.phone) continue;

      const lastDate = new Date(cli.lastVisit || cli.createdAt);
      const dias     = Math.floor((Date.now() - lastDate.getTime()) / 86_400_000);

      if (dias < 30 || dias > 120) continue;

      await send(cli.phone, T.clienteInativo, [
        { name: "cliente_nome",     value: cli.name    || "Cliente" },
        { name: "dias_ausente",     value: String(dias)             },
        { name: "link_agendamento", value: APP_URL                  },
      ]);
    }
  }
);

// ─────────────────────────────────────────────────────────────
// TRIGGER 4 — Agendamento CANCELADO → notifica clientes
// que costumam cortar naquele dia da semana (horário vago)
// ─────────────────────────────────────────────────────────────
export const onAppointmentCancelled = onDocumentUpdated(
  "appointments/{id}",
  async (event) => {
    const before = event.data?.before.data();
    const after  = event.data?.after.data();
    if (!before || !after) return;
    if (before.status === "CANCELADO") return;
    if (after.status  !== "CANCELADO") return;

    const diaSemana = new Date(after.date).getDay();
    const horario   = after.startTime;

    // Busca todos os clientes que já agendaram naquele dia da semana
    const apptSnap = await db
      .collection("appointments")
      .where("status", "==", "CONCLUIDO_PAGO")
      .get();

    const phonesSeen = new Set<string>();
    const candidatos: { name: string; phone: string }[] = [];

    for (const doc of apptSnap.docs) {
      const a = doc.data();
      if (!a.clientPhone || a.clientPhone === after.clientPhone) continue;
      if (phonesSeen.has(a.clientPhone)) continue;
      if (new Date(a.date).getDay() !== diaSemana) continue;
      phonesSeen.add(a.clientPhone);
      candidatos.push({ name: a.clientName || "Cliente", phone: a.clientPhone });
    }

    console.log(`📅 Horário vago ${horario} — ${candidatos.length} candidatos`);

    for (const cli of candidatos.slice(0, 10)) { // máx 10 notificações por slot
      await send(cli.phone, T.horarioVago, [
        { name: "cliente_nome", value: cli.name  },
        { name: "horario",      value: horario   },
        { name: "data",         value: fmt(after.date) },
        { name: "barbeiro",     value: after.professionalName || "Barbeiro" },
      ]);
    }
  }
);

// ─────────────────────────────────────────────────────────────
// SCHEDULED 7 — Aniversariantes do dia (todo dia às 09:30)
// ─────────────────────────────────────────────────────────────
const sendBirthdayMessages = (
  async () => {
    const hoje = new Date();
    const mmdd  = `${String(hoje.getMonth() + 1).padStart(2, "0")}-${String(hoje.getDate()).padStart(2, "0")}`;

    const snap = await db.collection("clients").get();
    let count = 0;

    for (const doc of snap.docs) {
      const cli = doc.data();
      if (!cli.phone || !cli.birthday) continue;
      const clientMmdd = String(cli.birthday).substring(5, 10); // MM-DD from YYYY-MM-DD
      if (clientMmdd !== mmdd) continue;

      await send(cli.phone, T.aniversario, [
        { name: "cliente_nome",  value: cli.name || "Cliente" },
        { name: "link_ativacao", value: APP_URL               },
      ]);
      count++;
    }

    console.log(`🎉 Aniversariantes: ${count} mensagens enviadas`);
  }
);

// ─────────────────────────────────────────────────────────────
// SCHEDULED 8 — Lembrete manutenção 15-20 dias (todo dia 10:30)
// ─────────────────────────────────────────────────────────────
const sendMaintenanceReminders = (
  async () => {
    const snap = await db.collection("clients").get();
    let count = 0;

    for (const doc of snap.docs) {
      const cli = doc.data();
      if (!cli.phone || !cli.lastVisit) continue;

      const dias = Math.floor((Date.now() - new Date(cli.lastVisit).getTime()) / 86_400_000);
      if (dias < 15 || dias > 22) continue; // janela de manutenção

      // Evita reenvio: verifica flag wppManutencaoSent resetada a cada 30 dias
      if (cli.wppManutencaoSent) {
        const sentDate = new Date(cli.wppManutencaoSentAt || 0);
        if ((Date.now() - sentDate.getTime()) < 30 * 86_400_000) continue;
      }

      const ok = await send(cli.phone, T.manutencaoCorte, [
        { name: "cliente_nome", value: cli.name  || "Cliente" },
        { name: "dias",         value: String(dias)           },
        { name: "link",         value: APP_URL                },
      ]);

      // Só marca como enviado se a Meta aceitou; se falhou, tenta de novo no próximo dia da janela
      if (!ok) continue;

      await doc.ref.update({
        wppManutencaoSent:   true,
        wppManutencaoSentAt: new Date().toISOString(),
      });
      count++;
    }

    console.log(`✂️ Manutenção: ${count} lembretes enviados`);
  }
);


// ─────────────────────────────────────────────────────────────
// SCHEDULED 9 — Promoção dia fraco (toda terça e quinta 11:00)
// Detecta dias com poucos agendamentos e avisa clientes inativos há 15-45 dias
// ─────────────────────────────────────────────────────────────
const sendPromoDiaFraco = (
  async () => {
    // Verifica se amanhã tem poucos agendamentos (< 3)
    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    const tomorrowStr = tomorrow.toISOString().split("T")[0];

    const apptSnap = await db.collection("appointments")
      .where("date", "==", tomorrowStr)
      .where("status", "in", ["AGENDADO", "CONFIRMADO"])
      .get();

    // Só dispara se tiver menos de 3 agendamentos amanhã
    if (apptSnap.size >= 3) {
      console.log(`📅 Promo dia fraco: amanhã tem ${apptSnap.size} agendamentos, não disparando.`);
      return;
    }

    const clientSnap = await db.collection("clients").get();
    const cfgDoc     = await db.collection("config").doc("main").get();
    const shopLink   = cfgDoc.data()?.bookingUrl || APP_URL;
    let count = 0;

    for (const doc of clientSnap.docs) {
      const cli = doc.data();
      if (!cli.phone) continue;

      // Clientes inativos há 15-45 dias (fora da janela de manutenção e inatividade)
      const dias = cli.lastVisit
        ? Math.floor((Date.now() - new Date(cli.lastVisit).getTime()) / 86_400_000)
        : 999;
      if (dias < 15 || dias > 45) continue;

      // Evita reenvio na mesma semana
      const lastPromo = cli.wppPromoSentAt ? new Date(cli.wppPromoSentAt) : null;
      if (lastPromo && (Date.now() - lastPromo.getTime()) < 7 * 86_400_000) continue;

      const fmtTomorrow = fmt(tomorrowStr);
      await send(cli.phone, T.promoDiaFraco, [
        { name: "cliente_nome",    value: cli.name || "Cliente" },
        { name: "descricao_promo", value: `Horários disponíveis amanhã (${fmtTomorrow}) com condição especial para você! ✂️` },
        { name: "validade",        value: `amanhã, ${fmtTomorrow}` },
        { name: "link",            value: shopLink },
      ]);

      await doc.ref.update({
        wppPromoSentAt: new Date().toISOString(),
      });
      count++;
    }

    console.log(`🎯 Promo dia fraco: ${count} mensagens enviadas para amanhã (${tomorrowStr})`);
  }
);

// ─────────────────────────────────────────────────────────────
// TRIGGER 5 — Agendamento concluído → cashback automático
// Envia mensagem de cashback após CONCLUIDO_PAGO
// ─────────────────────────────────────────────────────────────
export const onAppointmentCashback = onDocumentUpdated(
  "appointments/{id}",
  async (event) => {
    const before = event.data?.before.data();
    const after  = event.data?.after.data();
    if (!before || !after) return;
    if (before.status === "CONCLUIDO_PAGO") return;
    if (after.status  !== "CONCLUIDO_PAGO") return;
    if (!after.clientPhone || !after.price || after.price <= 0) return;

    // Busca configuração de cashback
    const cfgDoc = await db.collection("config").doc("main").get();
    const cfg    = cfgDoc.data();
    const pct    = cfg?.cashbackPercent || 5;
    const credito = Math.floor((after.price * pct) / 100);
    if (credito <= 0) return;

    // Atualiza cartela de fidelidade
    const cardSnap = await db
      .collection("loyaltyCards")
      .where("clientId", "==", after.clientId)
      .limit(1)
      .get();

    if (!cardSnap.empty) {
      const card = cardSnap.docs[0];
      await card.ref.update({ credits: (card.data().credits || 0) + credito });
    }

    // Cashback creditado — mensagem já incluída no template pos_atendimento
  }
);

// ─────────────────────────────────────────────────────────────
// HTTP PROXY — Asaas API (evita bloqueio CORS no browser)
// ─────────────────────────────────────────────────────────────
export const asaasProxy = onRequest(
  { cors: true, region: "us-central1", secrets: [SECRET_ASAAS] },
  async (req, res) => {
    if (req.method !== "POST") { res.status(405).send("Method Not Allowed"); return; }

    const { endpoint, method = "GET", body, env } = req.body;

    // A chave vem do servidor; a enviada pelo navegador é ignorada quando a do servidor existe.
    const key = (SECRET_ASAAS.value() || "").trim() || (req.body.key !== "server" ? req.body.key : "");
    if (!key) { res.status(400).json({ error: "Asaas key not configured" }); return; }

    // Só as operações que o site usa: clientes, cobranças e assinaturas.
    // Bloqueia o resto da conta (transferências, saques, estornos, dados da conta...).
    const ep = String(endpoint || "");
    const permitido = /^\/(customers|payments|subscriptions)(\/|\?|$)/.test(ep) && !/refund|\.\./i.test(ep);
    const metodo = String(method).toUpperCase();
    if (!permitido || !["GET", "POST", "PUT", "DELETE"].includes(metodo)) {
      console.warn(`asaasProxy bloqueou ${metodo} ${ep}`);
      res.status(403).json({ error: "Operação não permitida" });
      return;
    }

    const base = env === "producao"
      ? "https://api.asaas.com/v3"
      : "https://sandbox.asaas.com/api/v3";

    try {
      const response = await fetch(`${base}${endpoint}`, {
        method,
        headers: {
          "access_token": key,
          "Content-Type": "application/json",
          "User-Agent": "BarbeariaNj/1.0",
        },
        body: body ? JSON.stringify(body) : undefined,
      });

      const data = await response.json();
      if (!response.ok) {
        console.error(`Asaas ${method} ${endpoint} → ${response.status}:`, JSON.stringify(data));
      }
      res.status(response.status).json(data);
    } catch (err: any) {
      console.error("asaasProxy error:", err);
      res.status(500).json({ error: err.message });
    }
  }
);

// ─────────────────────────────────────────────────────────────
// HELPERS DE ASSINATURA — renovação do vencimento pelo Asaas
// ─────────────────────────────────────────────────────────────

/** Data de hoje (+n dias) no fuso de São Paulo, formato YYYY-MM-DD */
function spDate(addDays = 0): string {
  const d = new Date(Date.now() + addDays * 86_400_000);
  return d.toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" });
}

/** Só a parte da data (YYYY-MM-DD) de string, Timestamp do Firestore ou Date */
function soData(v: any): string {
  if (!v) return "";
  if (typeof v === "string") return v.split("T")[0];
  const d = typeof v.toDate === "function" ? v.toDate() : new Date(v);
  return isNaN(d.getTime()) ? "" : d.toISOString().split("T")[0];
}

/** Ciclo de cobrança no Asaas, igual ao usado na criação da assinatura (store.ts) */
function cicloAsaas(plan: any): string {
  const p = plan?.period;
  return p === "ANUAL" ? "YEARLY" : p === "SEMANAL" ? "WEEKLY" : "MONTHLY";
}

/** Soma um ciclo a uma data YYYY-MM-DD (mês: mantém o dia, limitado ao fim do mês) */
function somarCiclo(dataYMD: string, ciclo: string): string {
  const [y, m, d] = soData(dataYMD).split("-").map(Number);
  const addMeses = (n: number) => {
    const alvo   = new Date(Date.UTC(y, m - 1 + n, 1));
    const ultimo = new Date(Date.UTC(alvo.getUTCFullYear(), alvo.getUTCMonth() + 1, 0)).getUTCDate();
    alvo.setUTCDate(Math.min(d, ultimo));
    return alvo;
  };
  let r: Date;
  switch (ciclo) {
    case "WEEKLY":       r = new Date(Date.UTC(y, m - 1, d + 7));  break;
    case "BIWEEKLY":     r = new Date(Date.UTC(y, m - 1, d + 14)); break;
    case "QUARTERLY":    r = addMeses(3);  break;
    case "SEMIANNUALLY": r = addMeses(6);  break;
    case "YEARLY":       r = addMeses(12); break;
    default:             r = addMeses(1);
  }
  return r.toISOString().split("T")[0];
}

/**
 * Campos para renovar uma assinatura até `novoFim`.
 * Só estende (nunca encurta). Quando começa um novo período, zera os cortes,
 * como o botão Reativar do painel já fazia.
 */
function montarRenovacao(sub: any, novoFim: string): Record<string, any> {
  const fimAtual = soData(sub?.endDate);
  const upd: Record<string, any> = { status: "ATIVA" };
  if (!fimAtual || novoFim > fimAtual) {
    upd.endDate         = novoFim;
    upd.cutsThisPeriod  = 0;
    upd.periodStartDate = spDate(0);
    upd.blockedReason   = null;
    if (Array.isArray(sub?.memberCuts)) {
      upd.memberCuts = sub.memberCuts.map((mc: any) => ({ ...mc, cutsUsed: 0 }));
    }
  }
  return upd;
}

/** Acha a assinatura pela referência "sub_<id>" ou pelo id da assinatura no Asaas */
async function acharAssinatura(extRef: string, asaasSubId?: string) {
  if (extRef && extRef.startsWith("sub_")) {
    const d = await db.collection("subscriptions").doc(extRef.slice(4)).get();
    if (d.exists) return d;
  }
  if (asaasSubId) {
    const q = await db.collection("subscriptions")
      .where("asaasSubscriptionId", "==", asaasSubId).limit(1).get();
    if (!q.empty) return q.docs[0];
  }
  return null;
}

// ─────────────────────────────────────────────────────────────
// WEBHOOK — Asaas pagamento confirmado
// Cadastrar no Asaas: Configurações → Integrações → Webhooks
// URL: https://us-central1-financeiro-a7116.cloudfunctions.net/asaasWebhook
// Eventos: PAYMENT_RECEIVED, PAYMENT_CONFIRMED
// ─────────────────────────────────────────────────────────────
export const asaasWebhook = onRequest(
  { cors: true, region: "us-central1" },
  async (req, res) => {
    if (req.method !== "POST") { res.status(405).send("Method Not Allowed"); return; }

    // ── Validação do token Asaas ──────────────────────────────
    const WEBHOOK_TOKEN = "whsec_Or3lfJgfub5vn8C-NrXj7JE4rJcTmurvVhP-tOhLMKs";
    const receivedToken = req.headers["asaas-access-token"] || req.body?.token;
    if (receivedToken !== WEBHOOK_TOKEN) {
      console.warn("asaasWebhook: token inválido →", receivedToken);
      res.status(401).json({ error: "Unauthorized" });
      return;
    }

    try {
      const event   = req.body;
      const payment = event?.payment;
      if (!payment) { res.status(200).send("ok"); return; }

      const extRef  = payment.externalReference || "";
      const status  = event.event; // PAYMENT_RECEIVED | PAYMENT_CONFIRMED | PAYMENT_OVERDUE

      console.log(`Asaas webhook: ${status} | ref: ${extRef} | id: ${payment.id}`);

      // ── Cobrança de agendamento (ref: booking_clientId_date) ──
      if (extRef.startsWith("booking_") && (status === "PAYMENT_RECEIVED" || status === "PAYMENT_CONFIRMED")) {
        // Busca agendamento pelo asaasPaymentId ou externalReference
        const snap = await db.collection("appointments")
          .where("awaitingOnlinePayment", "==", true)
          .get();

        const match = snap.docs.find(d =>
          d.data().asaasPaymentId === payment.id ||
          `booking_${d.data().clientId}_${d.data().date}` === extRef
        );

        if (match) {
          await match.ref.update({
            status: "CONCLUIDO_PAGO",
            awaitingOnlinePayment: false,
            asaasPaymentId: payment.id,
          });
          console.log(`✅ Agendamento ${match.id} marcado como CONCLUIDO_PAGO via webhook`);

          // ── Envia pós-atendimento ao cliente após pagamento online ──
          const appt = match.data();
          if (appt.clientPhone) {
            await send(appt.clientPhone, T.posAtendimento, [
              { name: "cliente_nome",   value: appt.clientName       || "Cliente"  },
              { name: "link_avaliacao", value: APP_URL                             },
              { name: "servico",        value: appt.serviceName      || "Serviço"  },
              { name: "barbeiro",       value: appt.professionalName || "Barbeiro" },
            ]);
          }
        }
      }

      // ── Cobrança de assinatura (ref: sub_subscriptionId) ──
      // Localiza pela referência "sub_<id>" OU pelo id da assinatura no Asaas
      const pagoSub = status === "PAYMENT_RECEIVED" || status === "PAYMENT_CONFIRMED";
      if (pagoSub && (extRef.startsWith("sub_") || payment.subscription)) {
        const subDoc = await acharAssinatura(extRef, payment.subscription);
        if (subDoc) {
          const sub = subDoc.data()!;
          const wasPending = sub.status === "PENDENTE_PAGAMENTO";
          const cfgSub  = (await db.collection("config").doc("main").get()).data() || {};
          const planSub = (cfgSub.vipPlans || []).find((p: any) => p.id === sub.planId);

          // Renova o vencimento: cobre até (vencimento da cobrança + 1 ciclo).
          // Idempotente: o Asaas manda RECEIVED e CONFIRMED para o mesmo pagamento.
          const novoFim = somarCiclo(payment.dueDate || spDate(0), cicloAsaas(planSub));
          const update  = montarRenovacao(sub, novoFim);
          update.lastPaymentDate    = new Date().toISOString();
          update.lastAsaasPaymentId = payment.id;
          await subDoc.ref.update(update);
          console.log(`✅ Assinatura ${subDoc.id} paga (${payment.id}) → ATIVA até ${update.endDate || soData(sub.endDate)}`);

          // ── Dispara WhatsApp apenas na 1ª ativação (era PENDENTE_PAGAMENTO) ──
          if (wasPending) {
            const clientPhone = (sub.clientPhone || "").replace(/\D/g, "");
            if (clientPhone) {
              const endDate = update.endDate || soData(sub.endDate);

              await send(clientPhone, T.vipAtivado, [
                { name: "cliente_nome",    value: sub.clientName || "Cliente" },
                { name: "plano",           value: sub.planName   || "VIP"     },
                { name: "data_vencimento", value: fmt(endDate)                 },
              ]);
            }

            // Avisa a barbearia
            const cfgDoc    = await db.collection("config").doc("main").get();
            const shopPhone = (cfgDoc.data()?.whatsapp || "").replace(/\D/g, "");
            if (shopPhone) {
              const today = new Date().toISOString().split("T")[0];
              await send(shopPhone, T.novoAgendBarbeiro, [
                { name: "barbeiro_nome", value: cfgDoc.data()?.name || "Barbearia" },
                { name: "cliente_nome",  value: sub.clientName      || "Cliente"    },
                { name: "servico",       value: sub.planName         || "Plano VIP"  },
                { name: "horario",       value: ""                                   },
                { name: "data",          value: fmt(today)                           },
              ]);
            }
          }
        }
      }

      // ── Pagamento vencido ──
      // Só marca VENCIDA se o período pago já acabou. Assim, uma cobrança em aberto
      // no Asaas (ex.: cliente que pagou na mão) não deixa inadimplente quem está em dia.
      if (status === "PAYMENT_OVERDUE" && (extRef.startsWith("sub_") || payment.subscription)) {
        const subDoc = await acharAssinatura(extRef, payment.subscription);
        if (subDoc) {
          const sub = subDoc.data()!;
          const fim = soData(sub.endDate);
          if (fim && fim >= spDate(0)) {
            console.log(`ℹ️ Cobrança ${payment.id} vencida no Asaas, mas assinatura ${subDoc.id} está paga até ${fim}: status mantido`);
          } else if (sub.status !== "CANCELADA") {
            await subDoc.ref.update({ status: "VENCIDA" });
            console.log(`⚠️ Assinatura ${subDoc.id} marcada como VENCIDA via webhook`);
          }
        }
      }

      res.status(200).json({ received: true });
    } catch (err: any) {
      console.error("asaasWebhook error:", err);
      res.status(500).json({ error: err.message });
    }
  }
);
// ============================================================
// WHATSAPP INBOX — Recebe mensagens dos clientes via webhook
// e salva no Firestore. Também permite o ADM responder.
// URL: registrar no Meta → Webhook → messages
// ============================================================

// ─── Helper: envia texto livre (fora de template, dentro de 24h) ─────
async function sendTextMessage(toPhone: string, text: string): Promise<boolean> {
  const phoneId = SECRET_PHONE_ID.value();
  const token   = SECRET_TOKEN.value();
  if (!phoneId || !token) return false;
  const cleaned = toPhone.replace(/\D/g, "");
  const number  = cleaned.startsWith("55") ? cleaned : `55${cleaned}`;
  try {
    const res = await fetch(
      `https://graph.facebook.com/v18.0/${phoneId}/messages`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          messaging_product: "whatsapp",
          recipient_type: "individual",
          to: number,
          type: "text",
          text: { preview_url: false, body: text },
        }),
      }
    );
    if (!res.ok) {
      const errBody = await res.text();
      console.error(`❌ Meta API erro ${res.status}: ${errBody}`);
    }
    return res.ok;
  } catch (e) { console.error("sendTextMessage exception:", e); return false; }
}

// Número pessoal do ADM para receber notificações de mensagens recebidas
const ADMIN_PERSONAL_PHONE = "5521973708141"; // WhatsApp pessoal do dono // WhatsApp pessoal da barbearia

// ─── whatsappInbox — Webhook de mensagens recebidas ──────────────────
// GET  = verificação do Meta (challenge)
// POST = mensagens recebidas dos clientes
export const whatsappInbox = onRequest(
  { cors: true, secrets: [SECRET_PHONE_ID, SECRET_TOKEN, SECRET_VERIFY] },
  async (req, res) => {
    // ── GET: verificação do webhook Meta ──
    if (req.method === "GET") {
      const VERIFY_TOKEN = SECRET_VERIFY.value();
      const mode      = req.query["hub.mode"];
      const token     = req.query["hub.verify_token"];
      const challenge = req.query["hub.challenge"];
      if (mode === "subscribe" && token === VERIFY_TOKEN) {
        res.status(200).send(challenge);
      } else {
        res.status(403).send("Forbidden");
      }
      return;
    }

    // ── POST: mensagem recebida ──
    if (req.method === "POST") {
      try {
        const body = req.body;
        const entry = body?.entry?.[0];
        const changes = entry?.changes?.[0];
        const value = changes?.value;

        // Confirma recebimento imediatamente (Meta exige < 20s)
        res.status(200).json({ received: true });

        if (!value?.messages) return;

        for (const msg of value.messages) {
          const fromPhone = msg.from; // número com DDI
          const msgId     = msg.id;
          const timestamp = msg.timestamp;
          const type      = msg.type; // text, image, audio, etc.

          let text = "";
          let mediaUrl = "";
          let mediaCaption = "";

          if (type === "text") {
            text = msg.text?.body || "";
          } else if (type === "image" || type === "sticker") {
            const mediaId = msg.image?.id || msg.sticker?.id;
            mediaCaption  = msg.image?.caption || "";
            text = mediaCaption || (type === "sticker" ? "[🎭 Sticker]" : "[📷 Imagem]");
            // Busca URL real da mídia na Meta API
            if (mediaId) {
              try {
                const metaToken = SECRET_TOKEN.value();
                const metaRes = await fetch(
                  `https://graph.facebook.com/v18.0/${mediaId}`,
                  { headers: { Authorization: `Bearer ${metaToken}` } }
                );
                if (metaRes.ok) {
                  const metaData = await metaRes.json();
                  mediaUrl = metaData.url || "";
                  // Busca a imagem em si (a URL da Meta expira, mas serve para salvar)
                  if (mediaUrl) {
                    const imgRes = await fetch(mediaUrl, {
                      headers: { Authorization: `Bearer ${metaToken}` }
                    });
                    if (imgRes.ok) {
                      // Salva no imgBB para URL permanente
                      const imgBuf = await imgRes.arrayBuffer();
                      const b64 = Buffer.from(imgBuf).toString("base64");
                      const formData = new URLSearchParams();
                      formData.append("key", "da736db48f154b9108b23a36d4393848");
                      formData.append("image", b64);
                      const imgbbRes = await fetch("https://api.imgbb.com/1/upload", {
                        method: "POST",
                        body: formData,
                      });
                      if (imgbbRes.ok) {
                        const imgbbData = await imgbbRes.json();
                        mediaUrl = imgbbData?.data?.url || mediaUrl;
                      }
                    }
                  }
                }
              } catch (mediaErr) {
                console.error("Erro ao buscar mídia:", mediaErr);
              }
            }
          } else if (type === "audio" || type === "voice") {
            text = "[🎤 Áudio]";
          } else if (type === "document") {
            text = `[📄 ${msg.document?.filename || "Documento"}]`;
          } else if (type === "video") {
            text = "[🎬 Vídeo]";
          } else {
            text = `[${type}]`;
          }

          // Busca cliente pelo número
          const clientsSnap = await db.collection("clients")
            .where("phone", "==", fromPhone.replace(/^55/, ""))
            .limit(1).get();
          
          // Também tenta com 55 na frente
          let clientDoc = clientsSnap.docs[0];
          if (!clientDoc) {
            const snap2 = await db.collection("clients").get();
            clientDoc = snap2.docs.find(d => {
              const p = (d.data().phone || "").replace(/\D/g, "");
              const fp = fromPhone.replace(/\D/g, "");
              return fp.endsWith(p) || p.endsWith(fp);
            })!;
          }

          const clientId   = clientDoc?.id   || null;
          const clientName = clientDoc?.data()?.name || fromPhone;

          // Salva mensagem na coleção inbox
          const convId = `conv_${fromPhone.replace(/\D/g, "")}`;
          
          // Atualiza / cria conversa
          await db.collection("inbox").doc(convId).set({
            clientId,
            clientName,
            clientPhone: fromPhone,
            lastMessage: text,
            lastMessageAt: Number(timestamp) * 1000,
            unread: true,
            updatedAt: Date.now(),
          }, { merge: true });

          // Salva mensagem individual
          await db.collection("inbox").doc(convId)
            .collection("messages").doc(msgId).set({
              from: "client",
              text,
              type,
              mediaUrl: mediaUrl || null,
              timestamp: Number(timestamp) * 1000,
              createdAt: Date.now(),
            });

          console.log(`📨 Mensagem de ${clientName} (${fromPhone}): ${text}`);

          // ── Notifica ADM no WhatsApp pessoal ──
          const adminMsg = `📨 *Nova mensagem no sistema*

👤 *${clientName}*
📱 ${fromPhone}

💬 "${text}"

_Responda pelo sistema: https://novojeitobarbearia.pages.dev_`;
          console.log(`🔔 Notificando admin ${ADMIN_PERSONAL_PHONE}...`);
          const adminOk = await sendTextMessage(ADMIN_PERSONAL_PHONE, adminMsg);
          console.log(`🔔 Admin notificado: ${adminOk ? "✅ entregue" : "❌ falhou"}`);

          // ── Auto-resposta: redireciona para o WhatsApp comercial ──
          const AUTO_REPLY = `Olá, ${clientName.split(" ")[0]}! 👋 Você está no sistema automático de agendamentos da *Novo Jeito Barbearia*.

Para falar diretamente com nossa equipe de atendimento, chama a gente no WhatsApp comercial:

✂️ *Novo Jeito Barbearia*
📲 (21) 97370-8141

Estamos por lá de segunda a sábado! 😊`;

          await sendTextMessage(fromPhone, AUTO_REPLY);
          console.log(`↩️ Auto-resposta enviada para ${fromPhone}`);
        }
      } catch (err: any) {
        console.error("whatsappInbox error:", err);
      }
      return;
    }

    res.status(405).send("Method not allowed");
  }
);

// ─── whatsappReply — ADM responde pelo app ────────────────────────────
export const whatsappReply = onRequest(
  { cors: true, secrets: [SECRET_PHONE_ID, SECRET_TOKEN] },
  async (req, res) => {
    if (req.method !== "POST") { res.status(405).send("Method not allowed"); return; }
    try {
      // Garante que body foi parseado
      const body = req.body || {};
      console.log(`📤 whatsappReply body raw:`, JSON.stringify(body));
      const convId  = body.convId  as string | undefined;
      const toPhone = body.toPhone as string | undefined;
      const text    = body.text    as string | undefined;
      console.log(`📤 whatsappReply — convId: ${convId}, toPhone: ${toPhone}, textLen: ${text?.length}`);
      if (!toPhone || !text) { res.status(400).json({ error: "toPhone e text são obrigatórios" }); return; }
      if (!convId) { res.status(400).json({ error: "convId é obrigatório" }); return; }

      const ok = await sendTextMessage(toPhone, text);

      // Salva no Firestore independente de o Meta ter entregue ou não
      const msgRef = await db.collection("inbox").doc(convId)
        .collection("messages").add({
          from: "admin",
          text,
          type: "text",
          delivered: ok,
          timestamp: Date.now(),
          createdAt: Date.now(),
        });

      // Atualiza conversa
      await db.collection("inbox").doc(convId).set({
        lastMessage: text,
        lastMessageAt: Date.now(),
        unread: false,
      }, { merge: true });

      if (!ok) {
        console.warn(`⚠️ Mensagem salva no histórico mas não entregue pelo Meta (app não publicado ou fora da janela 24h). Para: ${toPhone}`);
        res.status(200).json({ sent: false, saved: true, msgId: msgRef.id, warning: "Mensagem salva mas não entregue. App não publicado ou fora da janela de 24h." });
        return;
      }

      res.status(200).json({ sent: true, msgId: msgRef.id });
    } catch (err: any) {
      console.error("whatsappReply error:", err);
      res.status(500).json({ error: err.message });
    }
  }
);

// ─────────────────────────────────────────────────────────────
// AGENDADOR ÚNICO — substitui as 9 tarefas agendadas separadas.
// O Cloud Scheduler cobra por tarefa (3 grátis por conta); com uma só,
// a cobrança some. Os horários continuam EXATAMENTE os mesmos de antes:
// roda nos minutos 0, 5, 10 e 30 de cada hora (horário de São Paulo) e
// dispara cada automação no seu horário original.
// ─────────────────────────────────────────────────────────────
const AUTOMACOES: { nome: string; quando: (h: number, m: number, dow: number) => boolean; run: () => Promise<any> }[] = [
  { nome: "sendReminders1h",          quando: (h, m)      => m === 0,                                  run: sendReminders1h },          // antes: "0 * * * *"
  { nome: "sendDailyAgenda",          quando: (h, m)      => h === 8  && m === 0,                      run: sendDailyAgenda },          // antes: "0 8 * * *"
  { nome: "sendVipExpiry3days",       quando: (h, m)      => h === 9  && m === 0,                      run: sendVipExpiry3days },       // antes: "0 9 * * *"
  { nome: "sendVipExpiry1day",        quando: (h, m)      => h === 9  && m === 5,                      run: sendVipExpiry1day },        // antes: "5 9 * * *"
  { nome: "sendInactiveClients",      quando: (h, m, dow) => h === 9  && m === 10 && dow === 1,        run: sendInactiveClients },      // antes: "10 9 * * 1"
  { nome: "sendBirthdayMessages",     quando: (h, m)      => h === 9  && m === 30,                     run: sendBirthdayMessages },     // antes: "30 9 * * *"
  { nome: "sendReminders24h",         quando: (h, m)      => h === 10 && m === 0,                      run: sendReminders24h },         // antes: "0 10 * * *"
  { nome: "sendMaintenanceReminders", quando: (h, m)      => h === 10 && m === 30,                     run: sendMaintenanceReminders }, // antes: "30 10 * * *"
  { nome: "sendPromoDiaFraco",        quando: (h, m, dow) => h === 11 && m === 0 && (dow === 2 || dow === 4), run: sendPromoDiaFraco }, // antes: "0 11 * * 2,4"
];

/** Hora, minuto e dia da semana (0 = domingo) de um instante, no fuso de São Paulo */
function horaSP(d: Date): { h: number; m: number; dow: number } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Sao_Paulo", hour: "2-digit", minute: "2-digit", weekday: "short", hourCycle: "h23",
  }).formatToParts(d);
  const get = (t: string) => parts.find(p => p.type === t)?.value || "";
  const dias = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  return { h: Number(get("hour")), m: Number(get("minute")), dow: dias.indexOf(get("weekday")) };
}

export const agendadorAutomacoes = onSchedule(
  {
    schedule: "0,5,10,30 * * * *",
    timeZone: "America/Sao_Paulo",
    secrets: [SECRET_PHONE_ID, SECRET_TOKEN],
    timeoutSeconds: 540,
  },
  async (event) => {
    // Usa o horário agendado (não o de execução), para um atraso de segundos não mudar o horário.
    const quando = event?.scheduleTime ? new Date(event.scheduleTime) : new Date();
    const { h, m, dow } = horaSP(quando);
    const doHorario = AUTOMACOES.filter(a => a.quando(h, m, dow));
    if (doHorario.length === 0) return;
    // Cada automação roda de forma independente: se uma falhar, as outras seguem (como antes).
    const res = await Promise.allSettled(doHorario.map(a => a.run()));
    res.forEach((r, i) => {
      if (r.status === "rejected") console.error(`❌ ${doHorario[i].nome} falhou:`, r.reason);
    });
  }
);
