import React, { useEffect, useState } from 'react'
import styled from 'styled-components'
import { PrimaryButton, BaseInput } from '../styles/SharedStyles'
import { StatusMessage } from '../styles/ui.styles'
import { getFirefoxSyncBridge } from './bridgeInstance'
import type { BridgeStatus } from './fxsync/bridge'

const Card = styled.div`
  margin: 12px 0;
  padding: 12px;
  border: 1px solid ${props => props.theme.border};
  border-radius: 8px;
  background: ${props => props.theme.surface};
  color: ${props => props.theme.text};
  font-size: 13px;
  line-height: 1.45;
`

const Title = styled.div`
  font-weight: 600;
  font-size: 14px;
  margin-bottom: 6px;
`

const Hint = styled.div`
  color: ${props => props.theme.textSecondary};
  font-size: 12px;
  margin-bottom: 10px;
`

const Field = styled(BaseInput)`
  padding: 10px 12px;
  margin-bottom: 8px;
`

const Row = styled.div`
  display: flex;
  gap: 8px;
  margin-top: 4px;
`

const SecondaryButton = styled.button`
  flex: 1;
  padding: 12px;
  border-radius: 8px;
  border: 1px solid ${props => props.theme.border};
  background: transparent;
  color: ${props => props.theme.text};
  font-weight: 600;
  font-size: 14px;
  cursor: pointer;

  &:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }
`

const LinkButton = styled.button`
  background: none;
  border: none;
  color: ${props => props.theme.primaryText};
  font-size: 12px;
  padding: 6px 0 0;
  cursor: pointer;
`

const formatTime = (time: number | null): string => (time ? new Date(time).toLocaleString() : 'not yet')

export const FirefoxSyncCard: React.FC = () => {
  const bridge = getFirefoxSyncBridge()
  const [status, setStatus] = useState<BridgeStatus | null>(bridge?.status ?? null)
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [code, setCode] = useState('')

  useEffect(() => (bridge ? bridge.subscribe(setStatus) : undefined), [bridge])

  if (!bridge || !status) return null

  const busy = status.busy

  const submitLogin = async (event: React.FormEvent) => {
    event.preventDefault()
    if (!email || !password) return
    await bridge.signIn(email, password)
    setPassword('')
  }

  const submitCode = async (event: React.FormEvent) => {
    event.preventDefault()
    if (!code.trim()) return
    await bridge.submitCode(code)
    setCode('')
  }

  return (
    <Card>
      <Title>Firefox Sync</Title>

      {status.phase === 'signed-out' && (
        <form onSubmit={submitLogin}>
          <Hint>
            Sign in with your Mozilla account to sync with Qwacky in Firefox on your computer. In Firefox, Add-ons must be ticked under Settings → Sync.
            Your password stays on this phone. Chrome's sync cannot be reached by other apps, so for Chrome use Export and Import below.
          </Hint>
          <Field type="email" autoComplete="username" placeholder="Mozilla account email" value={email} onChange={e => setEmail(e.target.value)} disabled={busy} />
          <Field type="password" autoComplete="current-password" placeholder="Password" value={password} onChange={e => setPassword(e.target.value)} disabled={busy} />
          <PrimaryButton type="submit" disabled={busy || !email || !password}>{busy ? 'Signing in…' : 'Sign in'}</PrimaryButton>
        </form>
      )}

      {status.phase === 'verify' && status.verification !== 'email-link' && (
        <form onSubmit={submitCode}>
          <Hint>
            {status.verification === 'totp'
              ? 'Enter the code from your authenticator app.'
              : `Mozilla emailed a confirmation code to ${status.email}. Enter it here.`}
          </Hint>
          <Field inputMode="numeric" autoComplete="one-time-code" placeholder="Code" value={code} onChange={e => setCode(e.target.value)} disabled={busy} />
          <Row>
            <SecondaryButton type="button" onClick={() => bridge.cancelSignIn()} disabled={busy}>Cancel</SecondaryButton>
            <PrimaryButton type="submit" disabled={busy || !code.trim()} style={{ flex: 1 }}>{busy ? 'Checking…' : 'Confirm'}</PrimaryButton>
          </Row>
          {status.verification === 'email-code' && <LinkButton type="button" onClick={() => bridge.resendCode()} disabled={busy}>Send a new code</LinkButton>}
        </form>
      )}

      {status.phase === 'verify' && status.verification === 'email-link' && (
        <>
          <Hint>Mozilla emailed {status.email}. Open that email, confirm the sign-in, then tap Continue.</Hint>
          <Row>
            <SecondaryButton type="button" onClick={() => bridge.cancelSignIn()} disabled={busy}>Cancel</SecondaryButton>
            <PrimaryButton type="button" onClick={() => bridge.confirmEmailLink()} disabled={busy} style={{ flex: 1 }}>{busy ? 'Checking…' : 'Continue'}</PrimaryButton>
          </Row>
        </>
      )}

      {status.phase === 'ready' && (
        <>
          <Hint>
            Signed in as <strong>{status.email}</strong>. Last synced: {status.syncing ? 'syncing…' : formatTime(status.lastSync)}.
            Turn on "Sync across devices" above to choose what is shared.
          </Hint>
          <Row>
            <SecondaryButton type="button" onClick={() => bridge.signOut()} disabled={status.syncing}>Sign out</SecondaryButton>
            <PrimaryButton type="button" onClick={() => bridge.syncNow()} disabled={status.syncing} style={{ flex: 1 }}>{status.syncing ? 'Syncing…' : 'Sync now'}</PrimaryButton>
          </Row>
        </>
      )}

      {status.notice && <StatusMessage type="info">{status.notice}</StatusMessage>}
      {status.error && <StatusMessage type="error">{status.error}</StatusMessage>}
    </Card>
  )
}
