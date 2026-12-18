import type { SubscriberArgs, SubscriberConfig } from "@medusajs/framework"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { readResendConfig } from "../modules/resend/config"
import type { OrderEmailData } from "../modules/resend/service"

// The PDV fills checkout with this placeholder when the buyer gives no email.
const PDV_PLACEHOLDER = /^pdv-[^@]*@bunker81\.com\.br$/i

/** Retirada na loja: o cliente busca o pacote, sem postagem nem rastreio (mesma regra do PDV). */
const RETIRADA = /retirad|retirar|pickup/i

/**
 * Valores da Medusa podem chegar como número, texto ou BigNumber ({ numeric } / { value }).
 * Devolve NaN quando não há valor, para o chamador decidir o que usar no lugar.
 */
export function numero(valor: unknown): number {
  if (typeof valor === "number") return valor
  if (typeof valor === "string" && valor.trim()) return Number(valor)
  if (valor && typeof valor === "object") {
    const v = valor as { numeric?: unknown; value?: unknown }
    if (v.numeric !== undefined) return numero(v.numeric)
    if (v.value !== undefined) return numero(v.value)
    return Number(valor)
  }
  return NaN
}

const primeiroValido = (...valores: unknown[]) => {
  for (const valor of valores) {
    const n = numero(valor)
    if (Number.isFinite(n)) return n
  }
  return NaN
}

/** Pedido com os dados que os e-mails mostram; compartilhado pelos avisos de separado e enviado. */
export async function lerPedido(container: SubscriberArgs<unknown>["container"], orderId: string) {
  const query = container.resolve(ContainerRegistrationKeys.QUERY)
  const { data: [order] } = await query.graph({
    entity: "order",
    // "items.*" e não "items.quantity": a Medusa traduz "items.quantity" para o campo do item de linha
    // e a quantidade do pedido volta vazia, o que zerava total e mostrava "NaN×" no e-mail.
    fields: [
      "id", "display_id", "email", "total", "subtotal", "shipping_total", "discount_total", "metadata",
      "items.*", "shipping_methods.name",
      "shipping_address.first_name", "shipping_address.last_name",
    ],
    filters: { id: orderId },
  })
  if (!order) throw new Error(`Order ${orderId} not found for email`)

  const pdv = (order.metadata as Record<string, unknown> | null)?.origem === "PDV"
  const nome = [order.shipping_address?.first_name, order.shipping_address?.last_name]
    .filter(Boolean).join(" ") || "cliente"
  const items = (order.items ?? []).filter(Boolean).map((item) => {
    const i = item as unknown as Record<string, unknown> & { detail?: Record<string, unknown> }
    const quantidade = primeiroValido(i.quantity, i.raw_quantity, i.detail?.quantity, i.detail?.raw_quantity)
    const unitario = primeiroValido(i.unit_price, i.raw_unit_price)
    const variante = typeof i.variant_title === "string" && i.variant_title !== "Default" ? i.variant_title : ""
    return {
      title: [String(i.title ?? i.product_title ?? "Item"), variante].filter(Boolean).join(" — "),
      // Sem dado confiável fica NaN, e o e-mail omite o número em vez de mostrar valor errado.
      quantity: quantidade,
      total: primeiroValido(i.total, i.subtotal, unitario * quantidade),
    }
  })
  const somaItens = items.every((item) => Number.isFinite(item.total))
    ? items.reduce((soma, item) => soma + item.total, 0)
    : NaN
  const frete = primeiroValido(order.shipping_total)
  const desconto = primeiroValido(order.discount_total)
  const total = primeiroValido(order.total)
  const entrega = (order.shipping_methods ?? []).map((m) => m?.name).filter(Boolean)[0] ?? ""
  const payload: OrderEmailData = {
    id: order.id,
    display_id: order.display_id!,
    customer_name: nome,
    email: order.email ?? "",
    // Sem total confiável, soma itens + frete − desconto; se nem isso der, o e-mail omite o total.
    total: Number.isFinite(total)
      ? total
      : somaItens + (Number.isFinite(frete) ? frete : 0) - (Number.isFinite(desconto) ? desconto : 0),
    items,
    ...(Number.isFinite(frete) ? { shipping_total: frete } : {}),
    ...(Number.isFinite(desconto) && desconto > 0 ? { discount_total: desconto } : {}),
    ...(entrega ? { shipping_name: String(entrega) } : {}),
    retirada: RETIRADA.test(String(entrega)),
  }

  return { order, payload, pdv }
}

export function emailDoCliente(email: string | null | undefined) {
  return email && !PDV_PLACEHOLDER.test(email) ? email : null
}

export default async function orderPlacedEmail({ event: { data }, container }: SubscriberArgs<{ id: string }>) {
  const logger = container.resolve(ContainerRegistrationKeys.LOGGER)
  if (!readResendConfig(process.env)) {
    logger.warn(`Order email skipped for ${data.id}: Resend is not configured`)
    return
  }

  const { order, payload, pdv } = await lerPedido(container, data.id)

  const envios: { to: string; template: string }[] = []
  const cliente = emailDoCliente(order.email)
  if (cliente) envios.push({ to: cliente, template: "order-placed-customer" })
  // Counter sales are made by the staff themselves; only online orders alert the shop.
  const equipe = process.env.ORDER_NOTIFY_EMAIL?.trim()
  if (equipe && !pdv) envios.push({ to: equipe, template: "order-placed-admin" })
  if (!envios.length) return

  const notifications = container.resolve(Modules.NOTIFICATION)
  await notifications.createNotifications(
    envios.map((envio) => ({ ...envio, channel: "email", data: payload }))
  )
}

export const config: SubscriberConfig = {
  event: "order.placed",
  context: { subscriberId: "bunker-order-placed-email" },
}
