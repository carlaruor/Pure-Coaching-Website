import { notifyPrivateSupportQuestionnaire } from "../functions/submit-private-support-questionnaire/index.ts";

const [purchaseId, mode, ...extra] = Deno.args;
if (
  extra.length ||
  !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(purchaseId) ||
  (mode !== "test" && mode !== "live")
) {
  console.error(
    "Usage: retry-private-support-questionnaire-notification.ts PURCHASE_UUID test|live",
  );
  Deno.exit(2);
}

const outcome = await notifyPrivateSupportQuestionnaire({
  p_purchase_id: purchaseId,
  p_livemode: mode === "live",
});
console.log(outcome);
if (outcome !== "sent") Deno.exit(1);
