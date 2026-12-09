/**
 * The quickstart from the README: reais arrive by Pix and become USDC, then
 * pesos go to a recipient in Mexico by SPEI.
 *
 *   TROQPAY_API_KEY=tpk_test_... npx tsx examples/quickstart.ts
 *
 * The end-to-end test (npm run e2e) runs this file against the offline sandbox.
 */
import { TroqPay } from "@troqpay/sdk";

const troqpay = new TroqPay({ apiKey: process.env.TROQPAY_API_KEY! }); // tpk_test_...

// 1. BRL arrives by Pix and becomes USDC. Pay the Pix code from a bank app;
//    in the sandbox, the Pix pays itself in about 10 seconds.
const deposit = await troqpay.deposits.create({ rail: "pix", amount: "500.00" });
console.log(`Pix code: ${deposit.instructions.pixCode}`);
const received = await troqpay.deposits.waitFor(deposit.id);
if (received.status !== "completed") throw new Error(`Deposit ${received.id} ended ${received.status}`);
console.log(`Received ${received.creditedAmount} USDC, fee ${received.fee.total} ${received.fee.currency}`);

// 2. A recipient in Mexico (TroqPay finds the bank from the CLABE)
const luis = await troqpay.recipients.create({
  type: "spei", name: "Luis Pérez", relationship: "person", clabe: "012180001183597198",
});

// 3. Quote with the public fee table
const quote = await troqpay.quotes.create({
  type: "payout", recipientId: luis.id, sourceAmount: received.creditedAmount,
});
console.log(`Luis gets ${quote.targetAmount} MXN, fee ${quote.fee.total} ${quote.fee.currency}`);

// 4. Send pesos by SPEI. In production, the payout waits until the account
//    owner approves the payment in the TroqPay app.
const payout = await troqpay.payouts.create({
  quoteId: quote.id, recipientId: luis.id, purpose: "other_services",
});
const done = await troqpay.payouts.waitFor(payout.id);
if (done.status === "awaiting_approval") {
  console.log(`Payout ${done.id} waits until the account owner approves the payment in the TroqPay app: ${done.approvalUrl}`);
} else {
  console.log(`Payout ${done.id}: ${done.status}`);
}
