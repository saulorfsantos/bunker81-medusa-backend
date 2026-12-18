import { createHash } from "node:crypto"
import { AbstractNotificationProviderService } from "@medusajs/framework/utils"
import type {
  ProviderSendNotificationDTO,
  ProviderSendNotificationResultsDTO,
} from "@medusajs/framework/types"

type ResendOptions = {
  api_key: string
  from: string
  reply_to: string
  storefront_url: string
}

const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (character) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
})[character]!)

export type OrderEmailData = {
  id: string
  display_id: number | string
  customer_name: string
  email: string
  /** NaN (ou null, depois de serializado) quando o valor não pôde ser lido: o e-mail omite em vez de mostrar R$ 0,00. */
  total: number
  items: { title: string; quantity: number; total: number }[]
  shipping_total?: number
  discount_total?: number
  /** Nome do método de entrega escolhido no checkout, ex.: "Retirada na loja", "PAC". */
  shipping_name?: string
  /** Retirada na loja: textos falam em retirar, não em envio e rastreio. */
  retirada?: boolean
  /** Fulfillment id: one email per shipment step even when an order ships in parts. */
  ref?: string
  tracking_number?: string
  tracking_url?: string
}

const ORDER_TEXTS: Record<string, (order: OrderEmailData, numero: string) => { subject: string; paragrafos: string[] }> = {
  "order-placed-customer": (o, n) => ({
    subject: `Pedido ${n} recebido — Bunker 81`,
    paragrafos: [
      `Olá, ${o.customer_name}! Recebemos seu pedido ${n}. Obrigado por comprar na Bunker 81.`,
      o.retirada
        ? "Avisaremos por e-mail quando ele estiver separado e pronto para retirada na loja."
        : "Avisaremos por e-mail quando ele for enviado.",
    ],
  }),
  "order-placed-admin": (o, n) => ({
    subject: `Nova venda ${n}${valor(o.total) === undefined ? "" : ` — ${brl(o.total)}`}`,
    paragrafos: [
      `Nova venda na loja online: pedido ${n} de ${o.customer_name} (${o.email}).`,
      ...(o.shipping_name ? [`Entrega: ${o.shipping_name}.`] : []),
    ],
  }),
  "order-fulfilled-customer": (o, n) => o.retirada
    ? {
      subject: `Pedido ${n} pronto para retirada — Bunker 81`,
      paragrafos: [`Olá, ${o.customer_name}! Seu pedido ${n} está separado e pronto para retirada na loja.`, "Na retirada, informe o número do pedido."],
    }
    : {
      subject: `Pedido ${n} separado — Bunker 81`,
      paragrafos: [`Olá, ${o.customer_name}! Seu pedido ${n} foi separado e está sendo preparado para envio.`, "Mandaremos o código de rastreio assim que ele for postado."],
    },
  "order-shipped-customer": (o, n) => ({
    subject: `Pedido ${n} enviado — Bunker 81`,
    paragrafos: [`Olá, ${o.customer_name}! Seu pedido ${n} foi postado.`, ...(o.tracking_number ? [`Código de rastreio: ${o.tracking_number}`] : [])],
  }),
}
const ORDER_TEMPLATES = new Set(Object.keys(ORDER_TEXTS))

const brl = (value: unknown) =>
  (Number(value) || 0).toLocaleString("pt-BR", { style: "currency", currency: "BRL" })

/** Número utilizável ou undefined (NaN vira null quando a notificação é gravada; Number(null) seria 0). */
const valor = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : undefined)

// Paleta da marca (a mesma do PDV), com fundo claro para ler bem em qualquer cliente de e-mail.
const COR = { preto: "#0B0B0C", tan: "#C9A96A", texto: "#222222", suave: "#6B6862", linha: "#E4E0D8", fundo: "#F3F1EC" }
const FONTE = "Arial,Helvetica,sans-serif"

/** Moldura comum dos e-mails: cabeçalho escuro com a marca, cartão branco e rodapé. */
function layoutEmail(titulo: string, corpo: string, rodape: string, site: string) {
  const link = escapeHtml(site)
  return `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><title>${escapeHtml(titulo)}</title></head>` +
    `<body style="margin:0;padding:0;background:${COR.fundo}">` +
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${COR.fundo}"><tr><td align="center" style="padding:24px 12px">` +
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#FFFFFF;border-radius:6px;overflow:hidden;font-family:${FONTE};color:${COR.texto}">` +
    `<tr><td style="background:${COR.preto};padding:20px 28px"><span style="font-size:22px;font-weight:bold;letter-spacing:3px;color:${COR.tan}">BUNKER 81</span><br><span style="font-size:11px;letter-spacing:3px;color:#87847E">AIRSOFT</span></td></tr>` +
    `<tr><td style="padding:28px 28px 8px">${corpo}</td></tr>` +
    `<tr><td style="padding:8px 28px 28px;font-size:13px;line-height:1.5;color:${COR.suave}">${rodape}<a href="${link}" style="color:${COR.suave}">${link.replace(/^https:\/\//, "")}</a></td></tr>` +
    `</table></td></tr></table></body></html>`
}

export default class ResendNotificationProviderService extends AbstractNotificationProviderService {
  static identifier = "notification-resend"

  constructor(_container: Record<string, unknown>, private readonly options: ResendOptions) {
    super()
  }

  async send(notification: ProviderSendNotificationDTO): Promise<ProviderSendNotificationResultsDTO> {
    if (notification.channel === "email" && ORDER_TEMPLATES.has(notification.template)) {
      return this.sendOrder(notification)
    }
    if (notification.channel !== "email" || notification.template !== "customer-password-reset") {
      throw new Error("Unsupported Resend notification template or channel")
    }
    const resetUrl = notification.data?.reset_url
    if (typeof resetUrl !== "string") throw new Error("Missing customer reset URL")
    let url: URL
    try {
      url = new URL(resetUrl)
    } catch {
      throw new Error("Invalid customer reset URL")
    }
    if (url.origin !== this.options.storefront_url || url.pathname !== "/reset-password" ||
        url.username || url.password || url.hash || !url.searchParams.get("token") ||
        url.searchParams.get("email") !== notification.to) {
      throw new Error("Invalid customer reset URL")
    }

    // Stable across delivery retries; never put the raw reset token in headers or logs.
    const idempotencyKey = "customer-reset/" + createHash("sha256")
      .update(JSON.stringify([notification.to, resetUrl])).digest("hex")
    const link = escapeHtml(resetUrl)
    return this.deliver("password reset", idempotencyKey, {
      to: [notification.to],
      subject: "Redefina sua senha — Bunker 81",
      html: `<html lang="pt-BR"><body style="font-family:Arial,sans-serif;color:#222;line-height:1.6"><h1>Bunker 81</h1><h2>Redefina sua senha</h2><p>Recebemos um pedido para alterar a senha da sua conta.</p><p><a href="${link}" style="background:#222;color:#fff;padding:12px 20px;text-decoration:none;display:inline-block">Criar nova senha</a></p><p>Este link é temporário e só pode ser usado uma vez. Se ele expirar, solicite outro na loja.</p><p>Se você não pediu essa alteração, pode ignorar este e-mail. Sua senha continuará a mesma.</p><p>Precisa de ajuda? Responda a este e-mail.</p></body></html>`,
      text: `Bunker 81\n\nRecebemos um pedido para alterar a senha da sua conta.\n\nCrie sua nova senha: ${resetUrl}\n\nEste link é temporário e só pode ser usado uma vez. Se ele expirar, solicite outro na loja.\n\nSe você não pediu essa alteração, ignore este e-mail. Sua senha continuará a mesma.\n\nPrecisa de ajuda? Responda a este e-mail.`,
    })
  }

  private async sendOrder(notification: ProviderSendNotificationDTO): Promise<ProviderSendNotificationResultsDTO> {
    const order = notification.data as OrderEmailData | undefined
    if (!order?.id || !Array.isArray(order.items)) throw new Error("Missing order data")
    const numero = `#${order.display_id}`
    const { subject, paragrafos } = ORDER_TEXTS[notification.template](order, numero)

    const linhas = order.items.map((item) => {
      const qtd = valor(item.quantity)
      const preco = valor(item.total)
      return { qtd: qtd === undefined ? "" : `${qtd}×`, titulo: String(item.title), preco: preco === undefined ? "—" : brl(preco) }
    })
    const total = valor(order.total)
    const frete = valor(order.shipping_total)
    const desconto = valor(order.discount_total)
    const resumo: [string, string][] = []
    if (order.shipping_name || frete !== undefined) {
      const rotulo = order.shipping_name ? `Entrega (${order.shipping_name})` : "Entrega"
      resumo.push([rotulo, frete === undefined ? "—" : frete === 0 ? "Grátis" : brl(frete)])
    }
    if (desconto) resumo.push(["Desconto", `− ${brl(desconto)}`])

    const celula = `padding:10px 0;border-bottom:1px solid ${COR.linha};font-size:14px;vertical-align:top`
    const tabela =
      `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;margin:20px 0 8px">` +
      `<tr><td style="padding:0 0 6px;border-bottom:2px solid ${COR.preto};font-size:11px;letter-spacing:1px;color:${COR.suave}">ITEM</td><td style="padding:0 0 6px;border-bottom:2px solid ${COR.preto};font-size:11px;letter-spacing:1px;color:${COR.suave};text-align:right">VALOR</td></tr>` +
      linhas.map((l) =>
        `<tr><td style="${celula}">${l.qtd ? `<strong style="color:${COR.preto}">${l.qtd}</strong> ` : ""}${escapeHtml(l.titulo)}</td><td style="${celula};text-align:right;white-space:nowrap;padding-left:12px">${l.preco}</td></tr>`).join("") +
      resumo.map(([rotulo, v]) =>
        `<tr><td style="padding:8px 0 0;font-size:13px;color:${COR.suave}">${escapeHtml(rotulo)}</td><td style="padding:8px 0 0;font-size:13px;color:${COR.suave};text-align:right;white-space:nowrap">${v}</td></tr>`).join("") +
      (total === undefined ? "" :
        `<tr><td style="padding:12px 0 0;font-size:16px"><strong>Total</strong></td><td style="padding:12px 0 0;font-size:16px;text-align:right;white-space:nowrap"><strong>${brl(total)}</strong></td></tr>`) +
      `</table>`

    const urlRastreio = order.tracking_url && /^https:\/\//.test(order.tracking_url) ? order.tracking_url : ""
    const codigo = order.tracking_number
      ? `<p style="margin:0 0 14px;font-size:15px;line-height:1.5">Código de rastreio: <strong style="font-family:monospace;font-size:16px;letter-spacing:1px">${escapeHtml(order.tracking_number)}</strong></p>`
      : ""
    const botao = urlRastreio
      ? `<p style="margin:0 0 14px"><a href="${escapeHtml(urlRastreio)}" style="background:${COR.tan};color:${COR.preto};padding:12px 22px;text-decoration:none;display:inline-block;font-weight:bold;border-radius:4px">Acompanhar entrega</a></p>`
      : ""
    // O código de rastreio já tem bloco próprio; não repete no parágrafo.
    const textos = paragrafos.filter((p) => !p.startsWith("Código de rastreio:"))
    const corpo =
      `<h1 style="margin:0 0 16px;font-size:20px;line-height:1.3;color:${COR.preto}">${escapeHtml(subject.replace(/ — Bunker 81$/, ""))}</h1>` +
      textos.map((p) => `<p style="margin:0 0 14px;font-size:15px;line-height:1.5">${escapeHtml(p)}</p>`).join("") +
      codigo + botao + tabela

    const admin = notification.template === "order-placed-admin"
    const rodape = admin ? "" : "Dúvidas? É só responder a este e-mail.<br>"
    const textoResumo = resumo.map(([rotulo, v]) => `${rotulo}: ${v}`)
    return this.deliver("order", `${notification.template}/${order.ref ?? order.id}`, {
      to: [notification.to],
      subject,
      html: layoutEmail(subject, corpo, rodape, this.options.storefront_url),
      text: [
        "Bunker 81", "",
        ...paragrafos,
        ...(urlRastreio ? [`Acompanhe: ${urlRastreio}`] : []),
        "",
        ...linhas.map((l) => `${l.qtd ? `${l.qtd} ` : ""}${l.titulo} — ${l.preco}`),
        ...textoResumo,
        ...(total === undefined ? [] : [`Total: ${brl(total)}`]),
        ...(admin ? [] : ["", "Dúvidas? É só responder a este e-mail."]),
      ].join("\n"),
    })
  }

  private async deliver(label: string, idempotencyKey: string, email: { to: string[]; subject: string; html: string; text: string }) {
    let response: Response
    try {
      response = await fetch("https://api.resend.com/emails", {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
        headers: {
          Authorization: `Bearer ${this.options.api_key}`,
          "Content-Type": "application/json",
          "Idempotency-Key": idempotencyKey,
        },
        body: JSON.stringify({ from: this.options.from, reply_to: this.options.reply_to, ...email }),
      })
    } catch {
      // Transport errors may contain request details; do not expose credentials or reset links.
      throw new Error(`Resend ${label} delivery failed: network error or timeout`)
    }
    if (!response.ok) {
      throw new Error(`Resend ${label} delivery failed (HTTP ${response.status})`)
    }
    let result: { id?: unknown }
    try {
      result = await response.json() as { id?: unknown }
    } catch {
      throw new Error(`Resend ${label} delivery returned an invalid response`)
    }
    if (!result || typeof result.id !== "string" || !result.id) {
      throw new Error(`Resend ${label} delivery returned no message ID`)
    }
    return { id: result.id }
  }
}
