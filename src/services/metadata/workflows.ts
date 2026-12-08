/**
 * Classic tokens advertise scopes. Fine-grained tokens do not, so a missing
 * workflow scope can only be a hard error when GitHub sent x-oauth-scopes.
 */
export async function checkWorkflowPermission(
  gitDir: string,
  oauthScopes: string | null,
  run: (cmd: string, args: string[]) => Promise<string>,
): Promise<{ block?: string; warning?: string }> {
  let listing = '';
  try {
    listing = await run('git', ['-C', gitDir, 'ls-tree', '-r', '--name-only', 'HEAD']);
  } catch {
    return {};
  }
  const hasWorkflows = listing
    .split('\n')
    .some((line) => line.trim().startsWith('.github/workflows/'));
  if (!hasWorkflows) return {};
  const scopes = (oauthScopes ?? '')
    .split(',')
    .map((scope) => scope.trim())
    .filter(Boolean);
  const message =
    'This snapshot contains .github/workflows. Pushing those files requires Workflows: read and write. ' +
    'On a classic token that is the workflow scope. git-unas does not request admin:org.';
  if (scopes.length > 0 && !scopes.includes('workflow')) {
    return { block: message };
  }
  if (scopes.length === 0) {
    return {
      warning:
        message +
        ' A fine-grained token does not reveal that permission before the push; GitHub will reject the push if it is missing.',
    };
  }
  return {};
}

export function workflowPushError(message: string): string | null {
  if (!/workflow/i.test(message)) return null;
  return (
    'GitHub refused the push because the token cannot update .github/workflows. ' +
    'Grant Workflows: read and write (classic token: the workflow scope) and try again. ' +
    message
  );
}
