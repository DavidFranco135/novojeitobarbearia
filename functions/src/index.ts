// ============================================================
// functions/src/index.ts — Cloud Functions Firebase v2
// Barbearia Novo Jeito — Automação WhatsApp Business API
// ============================================================

import { onDocumentCreated, onDocumentUpdated, onDocumentWritten } from "firebase-functions/v2/firestore";
import { onSchedule } from "firebase-functions/v2/scheduler";
import { onRequest, onCall, HttpsError } from "firebase-functions/v2/https";
import { defineSecret } from "firebase-functions/params";
import { setGlobalOptions } from "firebase-functions/v2";
import * as admin from "firebase-admin";
import { randomInt } from "crypto";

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

        // Código de acesso (verificação de senha): trata antes de responder à Meta
        for (const m of value?.messages || []) {
          if (m?.type === "text") {
            try { await tratarCodigoDeAcesso(m.from, m.text?.body || ""); } catch (e) { console.error("verificação:", e); }
          }
        }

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

// =============================================================
// ACESSO SEGURO — login, senhas e verificação pelo WhatsApp
// -------------------------------------------------------------
// As senhas ficam no Firebase Authentication (criptografadas pelo
// Google). O banco não guarda mais senha nenhuma. O navegador só
// recebe o "e-mail técnico" da conta e entra com a senha digitada.
// A migração é automática: no primeiro login, a senha antiga é
// conferida, vira conta segura e é apagada do banco.
// =============================================================

/** Prefixo fixo somado à senha: o Firebase exige no mínimo 6 caracteres e as senhas antigas podem ter 4. */
const PAD_SENHA = "nj#2026::";
const DOMINIO_ACESSO = "acesso.novojeitobarbearia.com.br";
const ADMIN_EMAIL_PADRAO = "novojeitoadm@gmail.com";

type Conta =
  | { tipo: "admin"; uid: string; nome: string; legado: string | null; ref: admin.firestore.DocumentReference }
  | { tipo: "staff"; uid: string; id: string; nome: string; role: string; legado: string | null; ref: admin.firestore.DocumentReference }
  | { tipo: "cliente"; uid: string; id: string; nome: string; legado: string | null; ref: admin.firestore.DocumentReference };

const emailDaConta = (uid: string) => `${uid}@${DOMINIO_ACESSO}`;
const soDigitos = (s: any) => String(s || "").replace(/\D/g, "");

/** Celular no formato canônico brasileiro (55 + DDD + número, sem o 9 extra) para comparar números. */
function celularCanonico(s: any): string {
  let d = soDigitos(s).replace(/^0+/, "");
  if (!d.startsWith("55") && (d.length === 10 || d.length === 11)) d = "55" + d;
  if (d.length === 13 && d.startsWith("55") && d[4] === "9") d = d.slice(0, 4) + d.slice(5);
  return d;
}

function claimsDa(conta: Conta): Record<string, any> {
  if (conta.tipo === "admin") return { painel: true, admin: true, role: "ADMIN" };
  if (conta.tipo === "staff") return { painel: true, role: conta.role || "STAFF", staffId: conta.id };
  return { cliente: true, clientId: conta.id };
}

async function contaExiste(uid: string): Promise<boolean> {
  try { await admin.auth().getUser(uid); return true; } catch (e: any) {
    if (e?.code === "auth/user-not-found") return false;
    throw e;
  }
}

/** Cria ou atualiza a conta segura com a senha, define as permissões e apaga a senha antiga do banco. */
async function gravarSenha(conta: Conta, senha: string): Promise<void> {
  const password = PAD_SENHA + senha;
  const email = emailDaConta(conta.uid);
  if (await contaExiste(conta.uid)) {
    await admin.auth().updateUser(conta.uid, { password, email, disabled: false });
  } else {
    await admin.auth().createUser({ uid: conta.uid, email, password, displayName: conta.nome || undefined });
  }
  await admin.auth().setCustomUserClaims(conta.uid, claimsDa(conta));
  const del = admin.firestore.FieldValue.delete();
  if (conta.tipo === "admin") await conta.ref.set({ adminPassword: del }, { merge: true });
  else if (conta.tipo === "staff") await conta.ref.set({ password: del }, { merge: true });
  else await conta.ref.set({ password: del, temSenha: true }, { merge: true });
}

async function lerConfig(): Promise<any> {
  const s = await db.collection("config").doc("main").get();
  return s.exists ? s.data() : {};
}

async function contaAdmin(): Promise<Conta> {
  const cfg = await lerConfig();
  return {
    tipo: "admin", uid: "admin", nome: cfg.adminName || "Novo Jeito",
    // Igual ao login antigo: sem senha salva, valia a senha padrão
    legado: cfg.adminPassword ? String(cfg.adminPassword) : "654326",
    ref: db.collection("config").doc("main"),
  };
}

function contaStaff(doc: admin.firestore.DocumentSnapshot): Conta {
  const s: any = doc.data() || {};
  return { tipo: "staff", uid: `staff_${doc.id}`, id: doc.id, nome: s.name || "", role: s.role || "STAFF",
    legado: s.password ? String(s.password) : null, ref: doc.ref };
}

function contaCliente(doc: admin.firestore.DocumentSnapshot): Conta {
  const c: any = doc.data() || {};
  return { tipo: "cliente", uid: `cli_${doc.id}`, id: doc.id, nome: c.name || "",
    legado: c.password ? String(c.password) : null, ref: doc.ref };
}

/** Acha o cliente pelo celular ou e-mail, do mesmo jeito que o login antigo comparava. */
async function acharCliente(identificador: string): Promise<admin.firestore.DocumentSnapshot | null> {
  const id = String(identificador || "").trim();
  const low = id.toLowerCase();
  const tel = celularCanonico(id);
  const escolher = (docs: admin.firestore.QueryDocumentSnapshot[]) =>
    docs.find(d => (d.data() as any).temSenha) || docs.find(d => (d.data() as any).password) || docs[0] || null;

  if (low.includes("@")) {
    const q = await db.collection("clients").where("emailLower", "==", low).limit(10).get();
    if (!q.empty) return escolher(q.docs);
  } else if (soDigitos(id).length >= 8) {
    const q = await db.collection("clients").where("telefoneDigitos", "==", tel).limit(10).get();
    if (!q.empty) return escolher(q.docs);
  } else {
    return null;
  }
  // Antes da migração os clientes ainda não têm os campos de busca: procura na lista toda
  const meta = await db.collection("_credenciais").doc("_meta").get();
  if (meta.exists && (meta.data() as any).indexado) return null;
  const todos = await db.collection("clients").get();
  const achados = todos.docs.filter(d => {
    const c: any = d.data();
    return (c.email && String(c.email).toLowerCase() === low) || (tel && celularCanonico(c.phone) === tel);
  });
  return escolher(achados);
}

/** Descobre de quem é o login: admin, colaborador ou cliente (mesma ordem do login antigo). */
async function acharConta(identificador: string): Promise<Conta | null> {
  const id = String(identificador || "").trim();
  const low = id.toLowerCase();
  const cfg = await lerConfig();
  const adminEmail = String(cfg.adminEmail || ADMIN_EMAIL_PADRAO).toLowerCase();
  if (low === adminEmail || low === ADMIN_EMAIL_PADRAO) return contaAdmin();

  const st = await db.collection("staff").where("email", "==", id).limit(5).get();
  const ativo = st.docs.find(d => (d.data() as any).active !== false);
  if (ativo) return contaStaff(ativo);

  const cli = await acharCliente(id);
  return cli ? contaCliente(cli) : null;
}

const exigirTexto = (v: any, nome: string, min = 1) => {
  if (typeof v !== "string" || v.trim().length < min) throw new HttpsError("invalid-argument", `${nome} inválido.`);
  return v;
};

/**
 * entrar — prepara o login. Devolve o e-mail técnico da conta; o navegador
 * entra com ele + a senha digitada (quem confere a senha é o Firebase).
 * Se a conta ainda é do sistema antigo, confere a senha antiga e migra na hora.
 */
export const entrar = onCall(async (req) => {
  const identificador = exigirTexto(req.data?.identificador, "Login");
  const senha = exigirTexto(req.data?.senha, "Senha");
  const conta = await acharConta(identificador);
  if (!conta) throw new HttpsError("not-found", "Cadastro não encontrado.");

  if (await contaExiste(conta.uid)) {
    // Mantém as permissões em dia (ex.: cargo do colaborador mudou)
    await admin.auth().setCustomUserClaims(conta.uid, claimsDa(conta));
    return { email: emailDaConta(conta.uid), tipo: conta.tipo, id: (conta as any).id || "admin" };
  }
  if (conta.legado) {
    if (conta.legado !== senha) throw new HttpsError("permission-denied", "Senha incorreta.");
    await gravarSenha(conta, senha);
    return { email: emailDaConta(conta.uid), tipo: conta.tipo, id: (conta as any).id || "admin" };
  }
  if (conta.tipo === "cliente") return { precisaDefinirSenha: true, clientId: conta.id, nome: conta.nome };
  throw new HttpsError("failed-precondition", "Conta sem senha. Peça ao administrador para definir uma.");
});

// ── Verificação pelo WhatsApp (o cliente manda a mensagem; o sistema responde com o código) ──

let numeroDaBarbearia = "";
async function numeroWhatsAppDaBarbearia(): Promise<string> {
  if (numeroDaBarbearia) return numeroDaBarbearia;
  try {
    const r = await fetch(`https://graph.facebook.com/v20.0/${SECRET_PHONE_ID.value()}?fields=display_phone_number`, {
      headers: { Authorization: `Bearer ${SECRET_TOKEN.value()}` },
    });
    const j: any = await r.json();
    numeroDaBarbearia = soDigitos(j?.display_phone_number);
  } catch (e) { console.error("número da barbearia:", e); }
  // Reserva: o WhatsApp cadastrado nas configurações
  if (!numeroDaBarbearia) numeroDaBarbearia = celularCanonico((await lerConfig()).whatsapp).replace(/^(55\d{2})(\d{8})$/, "$19$2");
  return numeroDaBarbearia;
}

/** Mensagem de texto livre (permitida porque o cliente acabou de escrever para a barbearia). */
async function enviarTexto(paraDigitos: string, texto: string): Promise<boolean> {
  const r = await fetch(`https://graph.facebook.com/v20.0/${SECRET_PHONE_ID.value()}/messages`, {
    method: "POST",
    headers: { Authorization: `Bearer ${SECRET_TOKEN.value()}`, "Content-Type": "application/json" },
    body: JSON.stringify({ messaging_product: "whatsapp", to: paraDigitos, type: "text", text: { body: texto } }),
  });
  if (!r.ok) console.error("❌ enviarTexto:", await r.text());
  return r.ok;
}

const seisDigitos = () => String(randomInt(0, 1_000_000)).padStart(6, "0");
const QUINZE_MIN = 15 * 60 * 1000;

/** iniciarVerificacao — gera o código que o cliente vai mandar pelo WhatsApp. */
export const iniciarVerificacao = onCall({ secrets: [SECRET_PHONE_ID, SECRET_TOKEN] }, async (req) => {
  const identificador = exigirTexto(req.data?.identificador ?? req.data?.clientId, "Celular");
  let cli: admin.firestore.DocumentSnapshot | null = null;
  if (req.data?.clientId) {
    const s = await db.collection("clients").doc(String(req.data.clientId)).get();
    cli = s.exists ? s : null;
  } else {
    cli = await acharCliente(identificador);
  }
  if (!cli) throw new HttpsError("not-found", "Cadastro não encontrado.");
  const c: any = cli.data();
  const telefone = celularCanonico(c.phone);
  if (telefone.length < 12) throw new HttpsError("failed-precondition", "Cadastro sem celular válido. Fale com a barbearia.");

  // No máximo 5 pedidos por hora para o mesmo cliente
  const recentes = await db.collection("_verificacoes").where("clientId", "==", cli.id).get();
  const naUltimaHora = recentes.docs.filter(d => Date.now() - ((d.data() as any).criadoEm || 0) < 60 * 60 * 1000);
  if (naUltimaHora.length >= 5) throw new HttpsError("resource-exhausted", "Muitas tentativas. Tente de novo mais tarde.");

  const codigoEnvio = seisDigitos();
  const ref = await db.collection("_verificacoes").add({
    clientId: cli.id, telefone, codigoEnvio, codigoResposta: seisDigitos(),
    criadoEm: Date.now(), expira: Date.now() + QUINZE_MIN, respondido: false, usado: false, tentativas: 0,
  });
  return {
    verificacaoId: ref.id,
    codigo: codigoEnvio,
    whatsapp: await numeroWhatsAppDaBarbearia(),
    finalCelular: telefone.slice(-4),
    nome: c.name || "",
  };
});

/** Chamado pelo whatsappInbox: se a mensagem tem um código de acesso, responde com o código de confirmação. */
async function tratarCodigoDeAcesso(fromPhone: string, texto: string): Promise<void> {
  if (!/c[oó]digo/i.test(texto)) return;
  const m = texto.match(/\b(\d{6})\b/);
  if (!m) return;
  const q = await db.collection("_verificacoes").where("codigoEnvio", "==", m[1]).limit(5).get();
  const v = q.docs.find(d => { const x: any = d.data(); return !x.usado && x.expira > Date.now(); });
  if (!v) return;
  const x: any = v.data();
  // Só vale se a mensagem veio do celular do cadastro; o código vai SEMPRE para o celular do cadastro
  if (celularCanonico(fromPhone) !== x.telefone) {
    console.warn(`Verificação ${v.id}: mensagem de outro número, ignorada.`);
    return;
  }
  const ok = await enviarTexto(soDigitos(fromPhone),
    `🔐 Novo Jeito: seu código de confirmação é *${x.codigoResposta}*.\n\nDigite esse código no site para continuar. Ele vale por 15 minutos. Se não foi você, ignore esta mensagem.`);
  if (ok) await v.ref.update({ respondido: true });
}

/** Confere o código digitado (máx. 5 tentativas). Devolve os dados da verificação válida. */
async function conferirVerificacao(verificacaoId: any, codigo: any): Promise<{ ref: admin.firestore.DocumentReference; clientId: string }> {
  const ref = db.collection("_verificacoes").doc(exigirTexto(verificacaoId, "Verificação"));
  const s = await ref.get();
  const x: any = s.data();
  if (!s.exists || x.usado || x.expira < Date.now()) throw new HttpsError("deadline-exceeded", "Código expirado. Comece de novo.");
  if (!x.respondido) throw new HttpsError("failed-precondition", "Ainda não recebemos sua mensagem no WhatsApp.");
  if ((x.tentativas || 0) >= 5) throw new HttpsError("resource-exhausted", "Muitas tentativas. Comece de novo.");
  if (String(codigo || "").trim() !== x.codigoResposta) {
    await ref.update({ tentativas: admin.firestore.FieldValue.increment(1) });
    throw new HttpsError("permission-denied", "Código incorreto.");
  }
  return { ref, clientId: x.clientId };
}

/** conferirCodigo — só valida o código de confirmação (para liberar a tela de nova senha). */
export const conferirCodigo = onCall(async (req) => {
  await conferirVerificacao(req.data?.verificacaoId, req.data?.codigo);
  return { ok: true };
});

/**
 * definirSenha — todas as trocas de senha passam por aqui:
 *  • cliente com código do WhatsApp (esqueci a senha / primeiro acesso);
 *  • cliente que acabou de se cadastrar (conta criada há menos de 15 min e ainda sem senha);
 *  • painel (admin/equipe) definindo a senha de um cliente;
 *  • admin definindo a senha de um colaborador ou a própria.
 */
export const definirSenha = onCall(async (req) => {
  const senha = exigirTexto(req.data?.senha, "Senha", 4);
  const tok: any = req.auth?.token || {};

  if (req.data?.verificacaoId) {
    const v = await conferirVerificacao(req.data.verificacaoId, req.data.codigo);
    const doc = await db.collection("clients").doc(v.clientId).get();
    if (!doc.exists) throw new HttpsError("not-found", "Cadastro não encontrado.");
    const conta = contaCliente(doc);
    await gravarSenha(conta, senha);
    await v.ref.update({ usado: true });
    return { email: emailDaConta(conta.uid) };
  }

  if (req.data?.admin === true) {
    if (!tok.admin) throw new HttpsError("permission-denied", "Somente o administrador.");
    await gravarSenha(await contaAdmin(), senha);
    return { ok: true };
  }

  if (req.data?.staffId) {
    if (!tok.admin) throw new HttpsError("permission-denied", "Somente o administrador.");
    const doc = await db.collection("staff").doc(String(req.data.staffId)).get();
    if (!doc.exists) throw new HttpsError("not-found", "Colaborador não encontrado.");
    await gravarSenha(contaStaff(doc), senha);
    return { ok: true };
  }

  if (req.data?.clientId) {
    const doc = await db.collection("clients").doc(String(req.data.clientId)).get();
    if (!doc.exists) throw new HttpsError("not-found", "Cadastro não encontrado.");
    const conta = contaCliente(doc);
    if (!tok.painel) {
      // Cadastro novo feito pelo próprio cliente: só logo após criar e se ainda não tiver senha
      const criadoHa = Date.now() - (doc.createTime?.toMillis() || 0);
      if (criadoHa > QUINZE_MIN || conta.legado || (await contaExiste(conta.uid))) {
        throw new HttpsError("permission-denied", "Para criar a senha, confirme seu WhatsApp.");
      }
      // Não deixa um cadastro novo "copiar" o celular ou e-mail de um cliente que já existe
      const c: any = doc.data();
      const tel = celularCanonico(c.phone); const em = c.email ? String(c.email).toLowerCase() : "";
      const outros = [
        ...(tel ? (await db.collection("clients").where("telefoneDigitos", "==", tel).limit(5).get()).docs : []),
        ...(em ? (await db.collection("clients").where("emailLower", "==", em).limit(5).get()).docs : []),
      ].filter(d => d.id !== doc.id);
      if (outros.length) throw new HttpsError("already-exists", "Já existe um cadastro com este celular ou e-mail. Faça login ou use \"Esqueci minha senha\".");
    }
    await gravarSenha(conta, senha);
    return { email: emailDaConta(conta.uid) };
  }

  throw new HttpsError("invalid-argument", "Pedido inválido.");
});

/** sincronizarColaborador — colaborador desativado/apagado perde o acesso; ativo recebe o cargo atual. */
export const sincronizarColaborador = onCall(async (req) => {
  if (!(req.auth?.token as any)?.admin) throw new HttpsError("permission-denied", "Somente o administrador.");
  const staffId = exigirTexto(req.data?.staffId, "Colaborador");
  const uid = `staff_${staffId}`;
  if (!(await contaExiste(uid))) return { ok: true };
  const doc = await db.collection("staff").doc(staffId).get();
  if (!doc.exists || (doc.data() as any).active === false) {
    await admin.auth().updateUser(uid, { disabled: true });
    await admin.auth().revokeRefreshTokens(uid);
  } else {
    await admin.auth().updateUser(uid, { disabled: false });
    await admin.auth().setCustomUserClaims(uid, claimsDa(contaStaff(doc)));
  }
  return { ok: true };
});

/**
 * migrarSenhas — (admin) passa todas as senhas antigas para contas seguras de uma vez,
 * apaga as senhas do banco e cria os campos de busca por celular/e-mail.
 * Pode ser rodada várias vezes: continua de onde parou.
 */
export const migrarSenhas = onCall({ timeoutSeconds: 540, memory: "512MiB" }, async (req) => {
  if (!(req.auth?.token as any)?.admin) throw new HttpsError("permission-denied", "Somente o administrador.");
  const inicio = Date.now();
  const res = { clientes: 0, colaboradores: 0, admin: false, indexados: 0, erros: 0, completo: true };

  // Admin
  const cfg = await lerConfig();
  if (cfg.adminPassword || !(await contaExiste("admin"))) { await gravarSenha(await contaAdmin(), (await contaAdmin()).legado as string); res.admin = true; }

  // Colaboradores
  for (const d of (await db.collection("staff").get()).docs) {
    const conta = contaStaff(d);
    if (!conta.legado) continue;
    try { await gravarSenha(conta, conta.legado); res.colaboradores++; } catch (e) { res.erros++; console.error("staff", d.id, e); }
  }

  // Clientes: campos de busca + senhas, 10 por vez
  const clientes = (await db.collection("clients").get()).docs;
  let batch = db.batch(); let n = 0;
  for (const d of clientes) {
    const c: any = d.data();
    const tel = celularCanonico(c.phone); const em = c.email ? String(c.email).toLowerCase() : null;
    if (c.telefoneDigitos !== tel || (c.emailLower || null) !== em) {
      batch.set(d.ref, { telefoneDigitos: tel, emailLower: em }, { merge: true }); n++; res.indexados++;
      if (n >= 400) { await batch.commit(); batch = db.batch(); n = 0; }
    }
  }
  if (n) await batch.commit();

  const pendentes = clientes.filter(d => (d.data() as any).password);
  for (let i = 0; i < pendentes.length; i += 10) {
    if (Date.now() - inicio > 480_000) { res.completo = false; break; }
    await Promise.all(pendentes.slice(i, i + 10).map(async d => {
      const conta = contaCliente(d);
      try { await gravarSenha(conta, conta.legado as string); res.clientes++; } catch (e) { res.erros++; console.error("cliente", d.id, e); }
    }));
  }
  if (res.completo && !res.erros) await db.collection("_credenciais").doc("_meta").set({ indexado: true, migradoEm: Date.now() }, { merge: true });
  return res;
});

/** Mantém os campos de busca do cliente em dia quando o celular ou e-mail muda. */
export const indexarCliente = onDocumentWritten("clients/{id}", async (event) => {
  const depois: any = event.data?.after?.data();
  if (!depois) return;
  const tel = celularCanonico(depois.phone);
  const em = depois.email ? String(depois.email).toLowerCase() : null;
  if (depois.telefoneDigitos === tel && (depois.emailLower || null) === em) return;
  await event.data!.after.ref.set({ telefoneDigitos: tel, emailLower: em }, { merge: true });
});
