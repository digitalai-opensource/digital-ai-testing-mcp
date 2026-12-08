/**
 * Structured (JSON) payload for every tool that generates a curl / PowerShell command embedding the access key.
 *
 * The human text always carried a "do not save or share" warning, but the JSON payload — the default output format —
 * did not. An agent that
 * reads only the structured result must still see that the command contains a live credential.
 */
export const PLAINTEXT_KEY_WARNING =
  'This command embeds the active access key in plaintext. Have the user run it immediately; do not save it to a file, ' +
  'paste it into tickets or chat, commit it, or repeat it in a report.';

/**
 * Upload commands use Invoke-RestMethod -Form, which Windows PowerShell 5.1 (the Windows default) does not have, and the
 * answer did not say so.
 */
export const PS_FORM_NOTE =
  'psCommand needs PowerShell 6.1 or later (-Form). Windows PowerShell 5.1 rejects it: run curlCommand in Git Bash or WSL there.';

export function commandPayload(result: { endpoint: string; curlCommand: string; psCommand: string | null }): {
  endpoint: string; curlCommand: string; psCommand: string | null; psNote?: string; credentialWarning: string;
} {
  return {
    endpoint: result.endpoint, curlCommand: result.curlCommand, psCommand: result.psCommand,
    ...(result.psCommand && /\s-Form\s/.test(result.psCommand) ? { psNote: PS_FORM_NOTE } : {}),
    credentialWarning: PLAINTEXT_KEY_WARNING,
  };
}
