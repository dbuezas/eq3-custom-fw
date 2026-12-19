import { useAtomValue } from 'jotai'

import { chooserAtom, choose, closeChooser } from '@/device/androidBluetooth'
import { signalTint } from '@/lib/tint'

import { Sheet } from './Sheet'
import { Button } from './ui/button'

/**
 * THE DEVICE CHOOSER CHROME WOULD DRAW, for the Android app, where there is no browser to draw it.
 *
 * `navigator.bluetooth.requestDevice()` opens it (`device/androidBluetooth.ts`), so it appears at
 * exactly the moments Chrome's own would, and the app's code is the same on both. Mounted once in
 * `App.tsx`; it renders nothing unless a chooser is open, so in a browser it never shows.
 */
export function AndroidChooser() {
  const open = useAtomValue(chooserAtom)
  if (!open) return null

  return (
    <Sheet
      title="Choose a thermostat"
      description="Thermostats in range. Pick the one to connect."
      onClose={() => closeChooser()}
    >
      <div className="space-y-3">
        {open.candidates.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            Searching… Make sure Bluetooth is on and the thermostat is in range.
          </p>
        ) : (
          <ul className="space-y-2">
            {open.candidates.map((c) => (
              <li key={c.id}>
                <Button
                  className="h-auto w-full justify-between py-3 text-left"
                  variant="outline"
                  onClick={() => choose(c.id)}
                >
                  <span className="min-w-0 flex-1 truncate">{c.name || 'Thermostat'}</span>
                  <span className="ml-3 shrink-0 text-xs" style={{ color: signalTint(c.rssi) }}>
                    {c.rssi} dBm
                  </span>
                </Button>
              </li>
            ))}
          </ul>
        )}
        <Button className="w-full" variant="ghost" onClick={() => closeChooser()}>
          Cancel
        </Button>
      </div>
    </Sheet>
  )
}
