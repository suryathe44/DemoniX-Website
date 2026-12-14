# Google Sheets Auto-Save & Automatic Email Setup

1. Open [Google Sheets](https://sheets.google.com) and create a new spreadsheet (e.g. `DemoniX Customers & Billing`).
2. Click **Extensions → Apps Script**.
3. Replace the default code with the contents of `google-apps-script/Code.gs`.
4. Click **Project Settings (gear icon) → Script Properties → Add script property**:
   - Property: `WEBHOOK_SECRET`
   - Value: a strong secret string (same value as `GOOGLE_SHEETS_WEBHOOK_SECRET` in Render).
5. Click **Deploy → New deployment → Select type: Web app**:
   - Execute as: **Me**
   - Who has access: **Anyone** (protected by `WEBHOOK_SECRET` verification inside `doPost`).
6. Authorize the script when prompted (grants `SpreadsheetApp` and `MailApp` permissions).
7. Copy the **Web App URL** (`https://script.google.com/macros/s/.../exec`).
8. Add to Render Environment Variables (and local `.env`):
   - `GOOGLE_SHEETS_WEBHOOK_URL` = *(the Web App URL)*
   - `GOOGLE_SHEETS_WEBHOOK_SECRET` = *(the same secret)*

Every new customer registration, verified payment/invoice, and provisioned licence/deployment will now automatically append to your Google Sheet and send the customer their receipt, invoice details, and portal link!
