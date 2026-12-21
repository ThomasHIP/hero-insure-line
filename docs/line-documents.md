# LINE document processing

Production webhook stays at https://hero-insure.pages.dev/api/line/webhook and forwards the original body/signature to the document Worker.

## Production secrets

- LINE_CHANNEL_SECRET: actual channel secret for channel 2008306643 (not the channel ID).
- LINE_CHANNEL_ACCESS_TOKEN: legacy value; no longer used. The Worker issues 15-minute stateless tokens for channel 2008306643 from LINE_CHANNEL_SECRET, caches them privately in memory, and renews before expiry. No copied access token or Developers Console login is required.
- ADMIN_DASHBOARD_KEY: private, unpredictable administrator password. Set through Cloudflare secrets; never commit it.

GET /health reports only binding presence, administrator setup, and public LINE bot identity. It never returns credentials or customer data. Results are cached for 60 seconds.

## Customer flow

1. Upload an image/file in LINE. The Worker downloads with the channel token, stores in private R2, and verifies object metadata before confirming storage.
2. Type ยินยอมอ่านเอกสาร to consent to sending images to the existing OpenAI OCR service. Without consent, originals remain available for manual admin review.
3. Send more documents, then ส่งเอกสารครบแล้ว. Failed storage blocks submission.

JPEG/PNG/WebP up to 5 MB use the existing Supabase OCR service. PDFs and other files remain stored for manual review. Background OCR attempts up to four pending images per customer event; failed, oversized, unsupported, or remaining pending documents can be processed/retried individually in admin. OCR is always unverified until an administrator checks the original and records verification/corrections.

## Persistence and review

Existing KV keys are preserved. Private R2 holds strongly consistent case/user snapshots and independent document manifests, OCR results and review records. KV remains a compatibility mirror for case/user records. A throttled KV mirror does not erase a successfully stored R2 record. Voucher handling continues to use KV.

/admin requires ADMIN_DASHBOARD_KEY. Each stored document has a protected original download, OCR fields, warnings, editable corrections, and PENDING/VERIFIED/REJECTED review status. Original files and result sidecars have no public R2 URLs.

## Validation

Run npm test. Tests simulate signed LINE uploads, content download, R2 head verification, same-key KV throttling, duplicate webhook delivery, consent, Thai OCR fields, private file authorization, admin corrections, XSS, download errors, and storage errors. These mocked tests do not prove production LINE token configuration or an actual customer document round trip.

A separate direct request to the existing production OCR service successfully extracted a synthetic registration image on 2026-11-01. Final production acceptance still requires a real LINE upload to return successful storage, its protected original to download, and OCR/admin review of that same document.


## LINE OCR text and customer review

The customer can select “ยินยอมอ่านล่าสุด” or send “Read only latest doc.” / “อ่านเฉพาะเอกสารล่าสุด”. The worker reads only the latest stored document and replies with extracted fields, warnings, and instructions for corrections or confirmation. Saved successful OCR is reused; failed extraction is retried. “ยินยอมอ่านเอกสาร” reads up to the four latest stored documents. New uploads after consent also return their OCR text in the upload reply. Failed or unsupported extraction returns an explicit customer message.

Corrections use a message such as:

แก้ไข
ทะเบียน: กข 1234
จังหวัด: กรุงเทพมหานคร

Only named supported vehicle/policy fields are accepted. Invalid corrections are rejected without partial writes. The customer then sends “ยืนยันข้อมูล”. Editing and confirmation apply to the most recent successfully read document selected for review. The private .customer.json sidecar preserves customer changes separately from original .ocr.json output and staff .review.json verification. The protected admin dashboard shows customer corrections and confirmation status; customer confirmation never marks staff verification complete.

The upload is first saved as a durable private R2 job before webhook acknowledgement. Background event processing handles the LINE reply; the existing worker cron retries pending jobs. A LINE reply token can expire on a delayed retry, so saved data and delivery confirmation remain separate outcomes. No customer data is exposed by public health diagnostics.


## Four-step LINE document intake

Menus 1, 2 and 5 now guide: (1) car registration page, (2) previous/current policy or explicit “ไม่มีกรมธรรม์เดิม”, (3) ID card or driving licence, (4) recipient name, full postal address, mobile and email. New documents carry an intakeRole. Customers may choose a category explicitly before uploading additional pages. Automatic category assignment follows the next missing step; it is not a document-content authenticity check. Staff must verify the original documents.

Identity images are stored privately for staff review and never sent to the vehicle OCR endpoint. Contact data is entered using ชื่อ:, ที่อยู่:, มือถือ:, อีเมล:. Mobile and email format and mandatory fields are validated; changing contact data clears its prior confirmation. “ส่งเอกสารครบแล้ว” shows outstanding steps or a final summary. Only “ยืนยันส่งคำขอ”, after all required items are present, marks the case READY_FOR_REVIEW and confirms postal contact. Staff can view the postal contact and document categories in the protected admin dashboard. Legacy uncategorized files are retained and do not automatically satisfy a named category.


## Guided website upload

Public form: https://hero-insure.pages.dev/upload/. A new website visitor explicitly starts an isolated case. LINE menu 1/2/5 instead mints a private 24-hour link to the existing LINE case. Tokens appear only in the URL fragment, are SHA-256 indexed in private R2, and are required as a bearer header for every customer-case operation. Never treat a case number as authorization. Pages proxies only the fixed customer API actions; uploads remain in the existing private R2 bucket. The form stores no document/contact data in browser persistent storage.

The web form separates registration, policy (or no-policy declaration), identity and postal contact, followed by explicit final confirmation. Each file is limited to 5 MB and a detected JPEG/PNG/WebP/PDF signature. Per-file upload IDs make retries idempotent. Identity files and PDFs remain for manual review. With explicit consent, vehicle/policy images can be read and corrected/confirmed in the form. Original OCR, customer corrections and staff review remain separate. Guest web cases are not linked to membership/points or expiry reminders. The protected staff dashboard lists web cases with the same document/contact review tools as LINE cases.


## Development branch acceptance (2026-12-21)

This branch makes web-only intake the default. Menu 1/2/5 and unsolicited LINE document uploads lead to the existing case-specific web wizard; LINE must not download new customer documents. Legacy chat intake remains opt-in via ENABLE_LEGACY_LINE_INTAKE=true for compatibility tests only. Do not set this flag in the new live workflow.

For a non-production preview, provision isolated CASES KV and DOCUMENTS R2 bindings (no production namespace or bucket), separate LINE test channel/credentials where available, and CUSTOMER_WEB_ORIGIN set to the exact Pages preview origin. Configure that preview's INSURE_INTAKE_DEV_WORKER_URL to its isolated worker URL. Preview Pages functions fail closed unless an isolated Worker URL is configured. Do not run wrangler deploy from this branch without approval.

For transaction acknowledgement set RESEND_API_KEY and RESEND_FROM_EMAIL as Worker secrets/config using an authenticated sender domain. The original existing HERO Insure PNG logo and contact 098-929-1598 appear in the transactional email; receipt contains case ID only, no original attachments, private URL, address, or ID data. The same receipt triggers a LINE push where the case has a LINE user. Provider acceptance is recorded separately from successful case submission, not presented as guaranteed inbox delivery. Failed notifications can be retried through the protected admin case form or a duplicate submit request within 23 hours; stable provider idempotency keys reduce duplicate sends. Beyond 23 hours staff must check provider logs before sending manually. No live credentials or production resources are needed for npm test. The admin dashboard retains its existing authorization scheme; moving query credentials to a secure session is recommended before broad admin access.

Acceptance evidence (local Node 24): npm test exits zero, including baseline LINE/voucher/storage behavior and the new synthetic three-document case with all originals downloaded by authorized staff only, explicit OCR consent, edits and customer confirmation, staff verification, no-policy contradiction prevention, rejected post-submit edits, success/failure/retry and duplicate acknowledgement. External APIs and R2/KV are mocked; production bindings, service credentials, OCR accuracy and delivery require staged/live acceptance separately.
