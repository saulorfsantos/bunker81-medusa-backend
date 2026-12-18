import type { ProviderSendNotificationDTO } from "@medusajs/framework/types"
import ResendNotificationProviderService from "../service"
import { readResendConfig } from "../config"

const env = {
  NODE_ENV: "production",
  RESEND_API_KEY: "test-secret",
  RESEND_FROM: "Bunker 81 <loja@bunker81.com.br>",
  STOREFRONT_URL: "https://bunker81.com.br",
}
const options = readResendConfig(env)!
const notification = {
  to: "buyer@example.com",
  channel: "email",
  template: "customer-password-reset",
  data: { reset_url: "https://bunker81.com.br/reset-password?token=secret-token&email=buyer%40example.com" },
} as ProviderSendNotificationDTO

describe("Resend configuration", () => {
  test("does not activate an email provider just because a storefront URL exists", () => {
    expect(readResendConfig({ STOREFRONT_URL: env.STOREFRONT_URL })).toBeNull()
  })
  test.each(["RESEND_API_KEY", "RESEND_FROM", "STOREFRONT_URL"])("rejects partial configuration without %s", (key) => {
    expect(() => readResendConfig({ ...env, [key]: "" })).toThrow("requires")
  })
  test.each(["not-a-url", "http://bunker81.com.br", "https://user:pass@bunker81.com.br", "https://bunker81.com.br/path", "https://bunker81.com.br?redirect=evil", "https://bunker81.com.br/#fragment"])("rejects invalid production origins: %s", (url) => {
    expect(() => readResendConfig({ ...env, STOREFRONT_URL: url })).toThrow("STOREFRONT_URL")
  })
  test("uses the real mailbox for replies and supports a separate reply address", () => {
    expect(options.reply_to).toBe("loja@bunker81.com.br")
    expect(readResendConfig({ ...env, RESEND_REPLY_TO: "support@example.com" })?.reply_to).toBe("support@example.com")
  })
})

describe("Resend reset delivery", () => {
  const originalFetch = global.fetch
  const fetchMock = jest.fn()
  const service = new ResendNotificationProviderService({}, options)

  beforeEach(() => {
    fetchMock.mockReset().mockResolvedValue({ ok: true, json: async () => ({ id: "email-id" }) })
    global.fetch = fetchMock
  })
  afterAll(() => { global.fetch = originalFetch })

  test("sends the reset to its owner, directs replies to Lark, and preserves the link", async () => {
    await expect(service.send(notification)).resolves.toEqual({ id: "email-id" })
    const [endpoint, request] = fetchMock.mock.calls[0]
    const body = JSON.parse(request.body)
    expect(endpoint).toBe("https://api.resend.com/emails")
    expect(body).toMatchObject({ from: env.RESEND_FROM, to: [notification.to], reply_to: "loja@bunker81.com.br" })
    expect(body.html).toContain("&amp;email=buyer%40example.com")
    expect(body.text).toContain(notification.data!.reset_url)
    expect(body).not.toHaveProperty("cc")
    expect(body).not.toHaveProperty("bcc")
    expect(request.redirect).toBe("error")
    expect(request.signal).toBeInstanceOf(AbortSignal)
  })

  test("deduplicates a retry while allowing a newly issued reset", async () => {
    await service.send(notification)
    await service.send(notification)
    await service.send({ ...notification, data: { reset_url: String(notification.data!.reset_url).replace("secret-token", "new-token") } })
    const keys = fetchMock.mock.calls.map(([, request]) => request.headers["Idempotency-Key"])
    expect(keys[0]).toBe(keys[1])
    expect(keys[2]).not.toBe(keys[0])
    expect(keys[0]).not.toContain("secret-token")
  })

  test.each([
    "https://attacker.example/reset-password?token=secret-token&email=buyer%40example.com",
    "https://bunker81.com.br/reset-password?token=secret-token&email=other%40example.com",
    "https://bunker81.com.br/reset-password?email=buyer%40example.com",
    "https://bunker81.com.br/other?token=secret-token&email=buyer%40example.com",
  ])("never sends a reset with an untrusted destination or mismatched recipient", async (reset_url) => {
    await expect(service.send({ ...notification, data: { reset_url } })).rejects.toThrow("Invalid customer reset URL")
    expect(fetchMock).not.toHaveBeenCalled()
  })

  test("rejects an unsupported template without sending", async () => {
    await expect(service.send({ ...notification, template: "other" })).rejects.toThrow("Unsupported")
    expect(fetchMock).not.toHaveBeenCalled()
  })

  test("does not claim success or expose the provider response when delivery fails", async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 403, json: async () => ({ message: "test-secret secret-token" }) })
    await expect(service.send(notification)).rejects.toThrow("Resend password reset delivery failed (HTTP 403)")
  })
  test("sanitizes transport errors", async () => {
    fetchMock.mockRejectedValue(new Error("test-secret secret-token"))
    await expect(service.send(notification)).rejects.toThrow("Resend password reset delivery failed: network error or timeout")
  })
  test("rejects success responses without a message ID", async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({}) })
    await expect(service.send(notification)).rejects.toThrow("no message ID")
  })
})

describe("Resend order emails", () => {
  const originalFetch = global.fetch
  const fetchMock = jest.fn()
  const service = new ResendNotificationProviderService({}, options)
  const data = { id: "order_1", display_id: 42, customer_name: "Ana <script>", email: "ana@example.com", total: 150,
    items: [{ title: "Pistola <BB>", quantity: 2, total: 150 }] }

  beforeEach(() => {
    fetchMock.mockReset().mockResolvedValue({ ok: true, json: async () => ({ id: "email-id" }) })
    global.fetch = fetchMock
  })
  afterAll(() => { global.fetch = originalFetch })

  test("confirms the order to the buyer with escaped content and one key per order", async () => {
    await service.send({ to: "ana@example.com", channel: "email", template: "order-placed-customer", data } as ProviderSendNotificationDTO)
    const [, request] = fetchMock.mock.calls[0]
    const body = JSON.parse(request.body)
    expect(body.subject).toBe("Pedido #42 recebido — Bunker 81")
    expect(body.from).toBe(env.RESEND_FROM)
    expect(body.html).toContain("Pistola &lt;BB&gt;")
    expect(body.html).not.toContain("<script>")
    expect(body.html).toContain("R$")
    expect(request.headers["Idempotency-Key"]).toBe("order-placed-customer/order_1")
  })

  test("alerts the shop with the total in the subject", async () => {
    await service.send({ to: "dono@example.com", channel: "email", template: "order-placed-admin", data } as ProviderSendNotificationDTO)
    const body = JSON.parse(fetchMock.mock.calls[0][1].body)
    expect(body.subject).toMatch(/^Nova venda #42 — R\$\s?150,00$/)
  })

  test("shipped email carries the tracking code and an escaped tracking link, one key per fulfillment", async () => {
    await service.send({ to: "ana@example.com", channel: "email", template: "order-shipped-customer",
      data: { ...data, ref: "ful_1", tracking_number: "AA123BR", tracking_url: "https://www.melhorrastreio.com.br/rastreio/AA123BR?x=1&y=2" } } as ProviderSendNotificationDTO)
    const [, request] = fetchMock.mock.calls[0]
    const body = JSON.parse(request.body)
    expect(body.subject).toBe("Pedido #42 enviado — Bunker 81")
    expect(body.html).toMatch(/Código de rastreio: <strong[^>]*>AA123BR<\/strong>/)
    expect(body.html).toContain("rastreio/AA123BR?x=1&amp;y=2")
    expect(request.headers["Idempotency-Key"]).toBe("order-shipped-customer/ful_1")
  })

  test("never links a non-https tracking URL", async () => {
    await service.send({ to: "ana@example.com", channel: "email", template: "order-fulfilled-customer",
      data: { ...data, tracking_url: "javascript:alert(1)" } } as ProviderSendNotificationDTO)
    const body = JSON.parse(fetchMock.mock.calls[0][1].body)
    expect(body.subject).toBe("Pedido #42 separado — Bunker 81")
    expect(body.html).not.toContain("javascript:")
  })

  test("e-mail do pedido mostra quantidade, preço, entrega e total com a marca", async () => {
    await service.send({ to: "ana@example.com", channel: "email", template: "order-placed-customer",
      data: { ...data, shipping_total: 12.5, shipping_name: "PAC", discount_total: 5, total: 157.5 } } as ProviderSendNotificationDTO)
    const body = JSON.parse(fetchMock.mock.calls[0][1].body)
    expect(body.html).toContain("BUNKER 81")
    expect(body.html).toContain("2×")
    expect(body.html).toMatch(/R\$\s?150,00/)
    expect(body.html).toContain("Entrega (PAC)")
    expect(body.html).toMatch(/R\$\s?157,50/)
    expect(body.html).not.toContain("NaN")
    expect(body.text).toMatch(/2× Pistola <BB> — R\$\s?150,00/)
  })

  test("valor ilegível não vira R$ 0,00 nem NaN", async () => {
    await service.send({ to: "ana@example.com", channel: "email", template: "order-placed-customer",
      data: { ...data, total: null, items: [{ title: "BB", quantity: null, total: null }] } } as unknown as ProviderSendNotificationDTO)
    const body = JSON.parse(fetchMock.mock.calls[0][1].body)
    expect(body.html).not.toContain("NaN")
    expect(body.html).not.toMatch(/R\$\s?0,00/)
    expect(body.html).not.toContain("<strong>Total</strong>")
  })

  test("retirada na loja fala em retirar, não em envio", async () => {
    await service.send({ to: "ana@example.com", channel: "email", template: "order-placed-customer",
      data: { ...data, retirada: true, shipping_name: "Retirada na loja", shipping_total: 0 } } as ProviderSendNotificationDTO)
    await service.send({ to: "ana@example.com", channel: "email", template: "order-fulfilled-customer",
      data: { ...data, retirada: true } } as ProviderSendNotificationDTO)
    const [recebido, separado] = fetchMock.mock.calls.map(([, r]) => JSON.parse(r.body))
    expect(recebido.html).toContain("pronto para retirada na loja")
    expect(recebido.html).not.toContain("quando ele for enviado")
    expect(recebido.html).toContain("Grátis")
    expect(separado.subject).toBe("Pedido #42 pronto para retirada — Bunker 81")
    expect(separado.html).not.toContain("rastreio")
  })
})
