import { ArrowLeft, ExternalLink } from 'lucide-react'
import { useSetAtom } from 'jotai'

import { leaveAboutAtom } from '@/state/atoms'

import { Button } from './ui/button'

export function About() {
  const leaveAbout = useSetAtom(leaveAboutAtom)

  return (
    <main className="mx-auto flex min-h-dvh max-w-2xl flex-col gap-6 px-4 py-5">
      <header className="flex items-center gap-3">
        <Button variant="ghost" onClick={() => leaveAbout()}>
          <ArrowLeft />
          Thermostats
        </Button>
        <h1 className="text-xl font-semibold">About</h1>
      </header>

      <section className="space-y-3 rounded-xl border p-4">
        <h2 className="font-semibold">eQ-3 Thermostat Controller</h2>
        <p className="text-sm text-muted-foreground">
          Original web application by <strong className="text-foreground">David Buezas</strong>.
          {' '}
          <a
            className="inline-flex items-center gap-1 text-primary underline underline-offset-4"
            href="https://github.com/dbuezas/eq3-custom-fw"
          >
            Original repository <ExternalLink className="size-3" />
          </a>
        </p>
        <p className="text-sm text-muted-foreground">
          Android version converted by <strong className="text-foreground">GitHub Copilot</strong>,
          an AI assistant.{' '}
          <a
            className="inline-flex items-center gap-1 text-primary underline underline-offset-4"
            href="https://github.com/rwg0/eq3-custom-fw/tree/main/androidapp"
          >
            Android app source <ExternalLink className="size-3" />
          </a>
        </p>
      </section>
    </main>
  )
}
