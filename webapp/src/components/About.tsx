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

      <section className="rounded-xl border p-4">
        <a
          className="inline-flex items-center gap-1 text-primary underline underline-offset-4"
          href="https://github.com/dbuezas/eq3-custom-fw"
        >
          github.com/dbuezas/eq3-custom-fw <ExternalLink className="size-3" />
        </a>
      </section>
    </main>
  )
}
