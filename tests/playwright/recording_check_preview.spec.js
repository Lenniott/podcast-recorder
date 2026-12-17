import { test, expect } from '@playwright/test'
import {
  stubYouTubeApi,
  createRoom,
  joinAsGuest,
  passRecordingCheck,
  expandPresenceTable,
  presenceRow,
  startViaGuestRequest,
  localCopyFiles,
  trackLiveSockets,
  closeLiveSockets
} from './helpers.js'

test('a rejected listen-back does not pass the check and native controls can recover', async ({ page }) => {
  await stubYouTubeApi(page)
  await createRoom(page, { name: `E2E Playback Failure ${Date.now()}`, password: 'playback-failure' })
  await page.getByRole('button', { name: 'Start Recording' }).click()
  const dialog = page.getByRole('dialog', { name: 'Mic check' })
  await expect(dialog).toBeVisible()

  // Reproduce a browser refusing playback, independently of WAV generation.
  await page.evaluate(() => {
    const nativePlay = HTMLMediaElement.prototype.play
    HTMLMediaElement.prototype.play = function () {
      if (this.closest('[role="dialog"]')) {
        window.retryCheckPlayback = () => nativePlay.call(this)
        return Promise.reject(new DOMException('Playback blocked by browser', 'NotAllowedError'))
      }
      return nativePlay.call(this)
    }
  })
  await dialog.getByRole('button', { name: 'Start mic check' }).click()
  await expect(async () => {
    await dialog.getByRole('button', { name: 'Listen back' }).click()
    await dialog.getByRole('button', { name: 'Play', exact: true }).click()
    await expect(dialog.locator('audio')).toHaveAttribute('src', /^blob:/, { timeout: 500 })
  }).toPass({ timeout: 15_000 })
  await expect(dialog.getByRole('button', { name: 'Sounds good' })).toBeDisabled()
  await expect(dialog.locator('.check-error')).toContainText('Could not play')
  await expect(page.getByRole('button', { name: 'Stop Recording' })).toBeVisible()

  // The browser's audio controls can start the same clip after a failed auto-start.
  await page.evaluate(() => window.retryCheckPlayback())
  await expect(dialog.locator('.check-error')).toHaveCount(0)
  await expect.poll(() => dialog.locator('audio').evaluate(el => el.currentTime)).toBeGreaterThan(0)
  await expect(dialog.getByRole('button', { name: 'Sounds good' })).toBeDisabled()
  await dialog.locator('audio').evaluate(el => el.pause())
  await expect(dialog.getByRole('button', { name: 'Sounds good' })).toBeEnabled()
})

test('host can play the guest listen-back clip from the presence table without downloading', async ({ browser }) => {
  const host = await browser.newPage()
  await stubYouTubeApi(host)
  const password = 'check-preview-listen'
  const roomUrl = await createRoom(host, { name: `E2E Check Preview ${Date.now()}`, password })

  const guest = await browser.newPage()
  await stubYouTubeApi(guest)
  await joinAsGuest(guest, roomUrl, { name: 'Alex', password })

  await expandPresenceTable(host)
  await startViaGuestRequest(host, guest)
  await passRecordingCheck(host)

  await expect(presenceRow(host, 'Alex').getByTestId('check-preview-waiting')).toBeVisible()
  await expect(presenceRow(guest, 'Host').getByTestId('check-preview-play')).toHaveCount(0)

  await passRecordingCheck(guest)

  const play = presenceRow(host, 'Alex').getByTestId('check-preview-play')
  await expect(play).toBeVisible({ timeout: 15_000 })
  await play.click()
  await expect.poll(async () => {
    return host.locator('.check-preview-audio').evaluate((el) => el.src || '')
  }).toMatch(/^blob:/)
  await expect.poll(() => host.locator('.check-preview-audio').evaluate(el => el.currentTime)).toBeGreaterThan(0)
  await expect(host.locator('.check-preview-audio')).toHaveJSProperty('muted', false)
  await expect(host.locator('.check-preview-audio')).toHaveJSProperty('volume', 1)

  await guest.close()
  await host.close()
})

test('host gets the guest test clip automatically without the guest clicking Listen back', async ({ browser }) => {
  const host = await browser.newPage()
  await stubYouTubeApi(host)
  const password = 'check-preview-auto'
  const roomUrl = await createRoom(host, { name: `E2E Check Auto ${Date.now()}`, password })

  const guest = await browser.newPage()
  await stubYouTubeApi(guest)
  await joinAsGuest(guest, roomUrl, { name: 'Alex', password })

  await expandPresenceTable(host)
  await startViaGuestRequest(host, guest)
  await passRecordingCheck(host)
  await expect(guest.getByRole('dialog', { name: 'Mic check' })).toBeVisible()
  await guest.getByRole('button', { name: 'Start mic check' }).click()

  await expect(presenceRow(host, 'Alex').getByTestId('check-preview-play')).toBeVisible({ timeout: 20_000 })

  await guest.close()
  await host.close()
})

test('guest requests review, seeks the same clip as the host and retries without rolling either take', async ({ browser }) => {
  const host = await browser.newPage()
  const guest = await browser.newPage()
  await stubYouTubeApi(host)
  await stubYouTubeApi(guest)
  await trackLiveSockets(host)
  const password = 'review-mic'
  const url = await createRoom(host, { name: 'Review ' + Date.now(), password })
  await joinAsGuest(guest, url, { name: 'Alex', password })
  await host.getByRole('button', { name: 'Start Recording' }).click()
  await passRecordingCheck(host)
  const own = guest.getByRole('dialog')
  const waiting = host.getByRole('dialog')
  async function ask() {
    await expect(async () => {
      const start = own.getByRole('button', { name: 'Start mic check' })
      if (await start.isVisible()) await start.click()
      const listen = own.getByRole('button', { name: 'Listen back' })
      if (await listen.isVisible()) await listen.click()
      const play = own.getByRole('button', { name: 'Play', exact: true })
      if (await play.isVisible()) await play.click()
      const stop = own.getByRole('button', { name: 'Stop', exact: true })
      if (await stop.isVisible()) await stop.click()
      await expect(own.getByText('Ask host to review')).toBeVisible({ timeout: 500 })
    }).toPass({ timeout: 30_000 })
    await own.getByText('Ask host to review').click()
    await expect(own.getByRole('button', { name: 'Sounds good' })).toHaveCount(0)
    await expect(waiting.getByText('Review requested')).toBeVisible()
  }
  await ask()
  const digest = dialog => dialog.locator('audio').evaluate(async el => {
    const wav = await (await fetch(el.src)).arrayBuffer()
    return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', wav)))
  })
  expect(await digest(waiting)).toEqual(await digest(own))
  await waiting.getByText('Request another test').click()
  await expect(own.getByText(/host suggests/)).toBeVisible()
  await own.getByRole('button', { name: 'retry mic check' }).click()
  await expect(waiting.getByText('Waiting for recorded audio…')).toBeVisible()
  await expect(own.getByRole('slider', { name: 'Seek recorded audio' })).toHaveCount(0)
  await ask()
  await closeLiveSockets(host)
  await expect(waiting.getByText('Review requested')).toBeHidden()
  await expect(waiting.getByText('Review requested')).toBeVisible({ timeout: 12000 })
  expect(await digest(waiting)).toEqual(await digest(own))
  const audio = waiting.locator('audio')
  await audio.evaluate(el => el.play())
  await expect(waiting.getByText('Sounds good')).toBeEnabled()
  await audio.evaluate(el => el.pause())
  const seek = waiting.getByRole('slider', { name: 'Seek recorded audio' })
  const box = await seek.boundingBox()
  await seek.click({ position: { x: box.width * 0.7, y: 12 } })
  await expect.poll(() => audio.evaluate(el => el.currentTime / el.duration)).toBeCloseTo(0.7, 1)
  await waiting.getByText('Sounds good').click()
  await expect(own.getByText('Your host approved this clip.')).toBeVisible()
  await own.getByRole('button', { name: 'Sounds good' }).click()
  await expect(host.getByTestId('check-turn')).toHaveAttribute('data-both-turns-passed', 'true')
  expect(await localCopyFiles(host)).toHaveLength(1)
  expect(await localCopyFiles(guest)).toHaveLength(1)
  await guest.close()
  await host.close()
})

test('changing microphones clears playback and a disconnected track cannot pass the check', async ({ page }) => {
  await stubYouTubeApi(page)
  await page.addInitScript(() => {
    const media = navigator.mediaDevices
    const open = media.getUserMedia.bind(media)
    const list = media.enumerateDevices.bind(media)
    media.enumerateDevices = async () => [...await list(), { deviceId: 'second', label: 'Second mic', kind: 'audioinput' }]
    media.getUserMedia = async constraints => {
      if (window.noInput) throw new DOMException('Disconnected', 'NotFoundError')
      if (constraints.audio?.deviceId?.exact !== 'second') return open(constraints)
      const stream = await open({ audio: true })
      const track = stream.getAudioTracks()[0]
      track.getSettings = () => ({ deviceId: 'second' })
      window.unplug = () => {
        window.noInput = true
        track.stop()
        track.dispatchEvent(new Event('ended'))
      }
      return stream
    }
  })
  await createRoom(page, { name: 'Switch ' + Date.now(), password: 'mic-switch' })
  await page.getByRole('button', { name: 'Start Recording' }).click()
  const dialog = page.getByRole('dialog')
  const listen = async () => {
    await expect(async () => {
      const start = dialog.getByRole('button', { name: 'Start mic check' })
      if (await start.isVisible()) await start.click()
      const back = dialog.getByRole('button', { name: 'Listen back' })
      if (await back.isVisible()) await back.click()
      const play = dialog.getByRole('button', { name: 'Play', exact: true })
      if (await play.isVisible()) await play.click()
      const stop = dialog.getByRole('button', { name: 'Stop', exact: true })
      if (await stop.isVisible()) await stop.click()
      await expect(dialog.getByRole('button', { name: 'Sounds good' })).toBeEnabled({ timeout: 500 })
    }).toPass({ timeout: 30_000 })
  }
  await listen()
  await dialog.getByRole('combobox').selectOption('second')
  await expect(dialog.getByRole('button', { name: 'Sounds good' })).toHaveCount(0)
  await expect(dialog.getByRole('slider', { name: 'Seek recorded audio' })).toHaveCount(0)
  await expect(dialog.getByRole('button', { name: 'Start mic check' })).toBeVisible()
  await listen()
  await page.evaluate(() => window.unplug())
  await expect(dialog.getByText(/Microphone disconnected/)).toBeVisible()
  await expect(dialog.getByRole('button', { name: 'Start mic check' })).toBeDisabled()
  await expect(dialog.getByRole('button', { name: 'Listen back' })).toHaveCount(0)
  await expect(dialog.getByRole('button', { name: 'Sounds good' })).toHaveCount(0)
  expect(await localCopyFiles(page)).toHaveLength(1)
})
