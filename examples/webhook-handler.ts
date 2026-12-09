/**
 * The webhook handler from the README, for runtimes with Request and Response.
 * TROQPAY_WEBHOOK_SECRET is the secret that webhookEndpoints.create returned.
 */
import { TroqPay, TroqPaySignatureError } from "@troqpay/sdk";

const troqpay = new TroqPay({ apiKey: process.env.TROQPAY_API_KEY! });

// A handler for any runtime with Request and Response.
export async function POST(request: Request): Promise<Response> {
  const rawBody = await request.text();
  try {
    const event = await troqpay.webhooks.verify(
      rawBody,
      request.headers.get("troqpay-signature"),
      process.env.TROQPAY_WEBHOOK_SECRET!, // whsec_...
    );
    if (event.type === "payout.completed") console.log(`Paid: ${event.data.payout.id}`);
    return new Response(null, { status: 200 });
  } catch (error) {
    if (error instanceof TroqPaySignatureError) return new Response(error.reason, { status: 400 });
    throw error;
  }
}
