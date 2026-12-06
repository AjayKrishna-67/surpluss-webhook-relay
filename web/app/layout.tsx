import type { ReactNode } from 'react'
import './style.css'

export const metadata = { title: 'Webhook operations' }
export default function Layout({ children }: { children: ReactNode }) {
  return <html lang="en"><body><main>{children}</main></body></html>
}
