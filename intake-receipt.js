// Transactional acknowledgement. No uploaded document, address, token or private URL is included.
export async function sendIntakeReceipt(env, record, receipt, getToken, persist) {
  const caseId = record.caseId;
  const message = "HERO Insure ได้รับคำขอหมายเลข " + caseId + " แล้ว เจ้าหน้าที่จะตรวจสอบและติดต่อกลับ ไม่ใช่การยืนยันความคุ้มครอง";
  if (receipt.email !== "ACCEPTED" && env.RESEND_API_KEY && env.RESEND_FROM_EMAIL) {
    try {
      const response = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {Authorization: "Bearer " + env.RESEND_API_KEY, "Content-Type": "application/json", "Idempotency-Key": "hero-insure-intake/" + caseId},
        body: JSON.stringify({
          from: env.RESEND_FROM_EMAIL, to: [record.postalContact.email], subject: "HERO Insure | ได้รับคำขอ " + caseId,
          text: message + "\nติดต่อ 098-929-1598",
          html: '<html lang="th"><body style="font-family:Arial,sans-serif;color:#14294b"><img src="https://hero-insure.pages.dev/assets/Logo_HERO_Insure_Bold.png" alt="HERO Insure" width="180"><h1 style="color:#ed1b5e">ได้รับคำขอแล้ว</h1><p>' + message + '</p><p>ติดต่อ 098-929-1598</p><p>Success Connection Co., Ltd.</p></body></html>'
        }),
        signal: AbortSignal.timeout(10000)
      });
      const result = await response.json();
      receipt.email = response.ok && typeof result.id === "string" ? "ACCEPTED" : "FAILED";
      if (receipt.email === "ACCEPTED") receipt.emailId = result.id;
    } catch { receipt.email = "FAILED"; }
    await persist();
  } else if (receipt.email !== "ACCEPTED") { receipt.email = "NOT_CONFIGURED"; await persist(); }
  if (record.lineUserId && receipt.line !== "ACCEPTED") {
    try {
      const response = await fetch("https://api.line.me/v2/bot/message/push", {
        method: "POST",
        headers: { Authorization: "Bearer " + await getToken(), "Content-Type": "application/json", "X-Line-Retry-Key": receipt.lineRetryKey },
        body: JSON.stringify({to: record.lineUserId, messages: [{type:"text", text:message}]}),
        signal: AbortSignal.timeout(10000)
      });
      receipt.line = response.ok || (response.status === 409 && response.headers.has("x-line-accepted-request-id")) ? "ACCEPTED" : "FAILED";
    } catch { receipt.line = "FAILED"; }
    await persist();
  }
}
