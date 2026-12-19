// Single HTML form template shared by the admin "new tenant" page and the
// signed invite link page.

export function escapeHtml(value: string): string {
	return value
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;");
}

export function tenantFormPage(title: string, action: string): string {
	title = escapeHtml(title);
	action = escapeHtml(action);
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>
	body { font-family: system-ui, sans-serif; max-width: 560px; margin: 40px auto; padding: 0 16px; color: #1a1a1a; }
	label { display: block; margin: 12px 0 4px; font-weight: 600; font-size: 14px; }
	input, select { width: 100%; padding: 8px; border: 1px solid #ccc; border-radius: 6px; box-sizing: border-box; font-size: 14px; }
	button { margin-top: 20px; padding: 10px 24px; background: #2563eb; color: #fff; border: 0; border-radius: 6px; font-size: 15px; cursor: pointer; }
	.hint { color: #666; font-size: 13px; margin-top: 8px; }
</style>
</head>
<body>
<h1>${title}</h1>
<form method="post" action="${action}">
	<label>Platform</label>
	<select name="platform"><option value="feishu">Feishu (飞书)</option><option value="lark">Lark</option></select>
	<label>App ID</label><input name="app_id" required>
	<label>App Secret</label><input name="app_secret" required>
	<label>Verification Token</label><input name="verification_token" required>
	<label>Encrypt Key (optional)</label><input name="encrypt_key">
	<label>E-commerce API Key</label><input name="ecom_api_key" required placeholder="ek_...">
	<label>Plan Tier</label>
	<select name="plan_tier"><option value="starter">starter</option><option value="pro">pro</option><option value="enterprise">enterprise</option></select>
	<button type="submit">Register tenant</button>
</form>
</body>
</html>`;
}

export function resultPage(title: string, bodyHtml: string): string {
	title = escapeHtml(title);
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>
	body { font-family: system-ui, sans-serif; max-width: 640px; margin: 40px auto; padding: 0 16px; color: #1a1a1a; }
	code { background: #f1f1f1; padding: 2px 6px; border-radius: 4px; word-break: break-all; }
</style>
</head>
<body>
<h1>${title}</h1>
${bodyHtml}
</body>
</html>`;
}

export function webhookHintPage(webhookUrl: string): string {
	return resultPage(
		"Tenant registered",
		`<p>Set the event subscription request URL in your Feishu/Lark app console to:</p>
<p><code>${escapeHtml(webhookUrl)}</code></p>
<p>Subscribe to the <code>im.message.receive_v1</code> event and enable the
<code>im:message</code>, <code>im:message:send_as_bot</code> permissions.</p>`,
	);
}
