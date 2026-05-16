// Supabase Auth Hook receiver — replaces @lovable.dev/webhooks-js.
// Uses the standard-webhooks HMAC scheme that Supabase Auth Hooks emit natively
// (headers: webhook-id, webhook-timestamp, webhook-signature "v1,<base64>").
//
// Secret format: Supabase's Auth Hook UI generates secrets in the form
//   v1,whsec_<base64-encoded-key>
// and rejects raw hex / unprefixed values. We must store the *exact* string
// Supabase emits in AUTH_WEBHOOK_SECRET (env), and on the verify path strip
// any leading "v1," version tag and any "whsec_" prefix before base64-decoding
// to recover the raw key bytes used for HMAC.
import * as React from 'react'
import { render } from '@react-email/components'
import { createClient } from '@supabase/supabase-js'
import { createFileRoute } from '@tanstack/react-router'
import { SignupEmail } from '@/lib/email-templates/signup'
import { InviteEmail } from '@/lib/email-templates/invite'
import { MagicLinkEmail } from '@/lib/email-templates/magic-link'
import { RecoveryEmail } from '@/lib/email-templates/recovery'
import { EmailChangeEmail } from '@/lib/email-templates/email-change'
import { ReauthenticationEmail } from '@/lib/email-templates/reauthentication'

const EMAIL_SUBJECTS: Record<string, string> = {
  signup: 'Confirm your email',
  invite: "You've been invited",
  magiclink: 'Your login link',
  recovery: 'Reset your password',
  email_change: 'Confirm your new email',
  reauthentication: 'Your verification code',
}

const EMAIL_TEMPLATES: Record<string, React.ComponentType<any>> = {
  signup: SignupEmail,
  invite: InviteEmail,
  magiclink: MagicLinkEmail,
  recovery: RecoveryEmail,
  email_change: EmailChangeEmail,
  reauthentication: ReauthenticationEmail,
}

const SITE_NAME = "ftttourist-123"
const SENDER_DOMAIN = "notify.tourism.interviewtracker.org"
const ROOT_DOMAIN = "tourism.interviewtracker.org"
const FROM_DOMAIN = "tourism.interviewtracker.org"

const MAX_TIMESTAMP_SKEW_SECONDS = 5 * 60

function redactEmail(email: string | null | undefined): string {
  if (!email) return '***'
  const [localPart, domain] = email.split('@')
  if (!localPart || !domain) return '***'
  return `${localPart[0]}***@${domain}`
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return bytes
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i]
  return diff === 0
}

// Standard-webhooks v1 signature: HMAC-SHA256 over `${id}.${timestamp}.${rawBody}`,
// secret base64-decoded if prefixed with 'whsec_'. Header carries one or more
// space-separated entries like 'v1,<base64-mac>'.
async function verifyStandardWebhook(
  rawBody: string,
  id: string | null,
  timestamp: string | null,
  signatureHeader: string | null,
  secret: string,
): Promise<'ok' | 'missing' | 'stale' | 'invalid'> {
  if (!id || !timestamp || !signatureHeader) return 'missing'

  const ts = Number(timestamp)
  if (!Number.isFinite(ts)) return 'invalid'
  const nowSec = Math.floor(Date.now() / 1000)
  if (Math.abs(nowSec - ts) > MAX_TIMESTAMP_SKEW_SECONDS) return 'stale'

  // Strip Supabase Auth Hook UI's "v1," version prefix if present, then the
  // standard "whsec_" prefix, then base64-decode to recover raw key bytes.
  // Falls back to UTF-8 bytes for legacy plain-string secrets (dev/test).
  let secretStr = secret
  if (secretStr.startsWith('v1,')) secretStr = secretStr.slice(3)
  const secretBytes = secretStr.startsWith('whsec_')
    ? base64ToBytes(secretStr.slice('whsec_'.length))
    : new TextEncoder().encode(secretStr)

  const key = await crypto.subtle.importKey(
    'raw',
    secretBytes,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const data = new TextEncoder().encode(`${id}.${timestamp}.${rawBody}`)
  const macBytes = new Uint8Array(await crypto.subtle.sign('HMAC', key, data))

  const candidates = signatureHeader.split(' ')
  for (const entry of candidates) {
    const [scheme, value] = entry.split(',')
    if (scheme !== 'v1' || !value) continue
    try {
      if (bytesEqual(macBytes, base64ToBytes(value))) return 'ok'
    } catch {
      // fall through
    }
  }
  return 'invalid'
}

export const Route = createFileRoute("/lovable/email/auth/webhook")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const webhookSecret = process.env.AUTH_WEBHOOK_SECRET

        if (!webhookSecret) {
          console.error('AUTH_WEBHOOK_SECRET not configured')
          return Response.json({ error: 'Server configuration error' }, { status: 500 })
        }

        const rawBody = await request.text()
        const verdict = await verifyStandardWebhook(
          rawBody,
          request.headers.get('webhook-id'),
          request.headers.get('webhook-timestamp'),
          request.headers.get('webhook-signature'),
          webhookSecret,
        )
        if (verdict !== 'ok') {
          console.error('Webhook verification failed', { verdict })
          return Response.json({ error: 'Invalid signature' }, { status: 401 })
        }

        let payload: any
        try {
          payload = JSON.parse(rawBody)
        } catch {
          return Response.json({ error: 'Invalid JSON' }, { status: 400 })
        }

        // Supabase Send-Email hook payload shape:
        //   { user: { email, ... }, email_data: { token, token_hash, redirect_to,
        //                                          email_action_type, site_url, ... } }
        const user = payload?.user ?? {}
        const data = payload?.email_data ?? {}
        const emailType: string = data.email_action_type
        const run_id = data.token_hash || data.token || crypto.randomUUID()
        const recipient: string = user.email
        const confirmationUrl: string =
          data.redirect_to ||
          (data.site_url && data.token_hash
            ? `${data.site_url}/auth/v1/verify?token=${data.token_hash}&type=${emailType}&redirect_to=${encodeURIComponent(data.redirect_to || data.site_url)}`
            : '')

        console.log('Received auth event', {
          emailType,
          email_redacted: redactEmail(recipient),
          run_id,
        })

        const EmailTemplate = EMAIL_TEMPLATES[emailType]
        if (!EmailTemplate) {
          console.error('Unknown email type', { emailType, run_id })
          return Response.json({ error: `Unknown email type: ${emailType}` }, { status: 400 })
        }

        const templateProps = {
          siteName: SITE_NAME,
          siteUrl: `https://${ROOT_DOMAIN}`,
          recipient,
          confirmationUrl,
          token: data.token,
          email: recipient,
          oldEmail: user.old_email,
          newEmail: data.new_email,
        }

        const element = React.createElement(EmailTemplate, templateProps)
        const html = await render(element)
        const text = await render(element, { plainText: true })

        const supabaseUrl = import.meta.env.VITE_SUPABASE_URL
        const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY
        if (!supabaseUrl || !supabaseServiceKey) {
          console.error('Missing Supabase environment variables')
          return Response.json({ error: 'Server configuration error' }, { status: 500 })
        }

        const supabase = createClient(supabaseUrl, supabaseServiceKey)
        const messageId = crypto.randomUUID()

        await supabase.from('email_send_log').insert({
          message_id: messageId,
          template_name: emailType,
          recipient_email: recipient,
          status: 'pending',
        })

        const { error: enqueueError } = await supabase.rpc('enqueue_email', {
          queue_name: 'auth_emails',
          payload: {
            run_id,
            message_id: messageId,
            to: recipient,
            from: `${SITE_NAME} <noreply@${FROM_DOMAIN}>`,
            sender_domain: SENDER_DOMAIN,
            subject: EMAIL_SUBJECTS[emailType] || 'Notification',
            html,
            text,
            purpose: 'transactional',
            label: emailType,
            queued_at: new Date().toISOString(),
          },
        })

        if (enqueueError) {
          console.error('Failed to enqueue auth email', { error: enqueueError, run_id, emailType })
          await supabase.from('email_send_log').insert({
            message_id: messageId,
            template_name: emailType,
            recipient_email: recipient,
            status: 'failed',
            error_message: 'Failed to enqueue email',
          })
          return Response.json({ error: 'Failed to enqueue email' }, { status: 500 })
        }

        console.log('Auth email enqueued', {
          emailType,
          email_redacted: redactEmail(recipient),
          run_id,
        })

        return Response.json({ success: true, queued: true })
      },
    },
  },
})
