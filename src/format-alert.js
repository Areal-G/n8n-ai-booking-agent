// n8n Code node "Format alert" (run once for all items).
// Turns n8n's error data into one staff-group message (HTML) with a link to the failed run.
const config = $('Config').first().json;
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const e = $input.first().json;
const node = e.execution?.lastNodeExecuted || e.trigger?.node?.name || 'unknown node';
const message = String(e.execution?.error?.message || e.trigger?.error?.message || 'unknown error').slice(0, 500);
const workflow = e.workflow?.name || 'unknown workflow';
const link = e.execution?.url ? `<a href="${esc(e.execution.url)}">open the run</a>` : 'no run link';
return [{
  json: {
    workflow,
    node,
    message,
    executionId: String(e.execution?.id ?? ''),
    staffChatId: config.staffChatId,
    text: `<b>Workflow failed</b>: ${esc(workflow)} at "${esc(node)}"\n${esc(message)}\n${link}`,
  },
}];
