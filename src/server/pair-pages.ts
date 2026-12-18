import { randomBytes } from "node:crypto"
import type { Response } from "express"

export function pairPage(res: Response, mobile: boolean) {
  const nonce = randomBytes(18).toString("base64")
  res.set(
    "Content-Security-Policy",
    `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`
  )
  const body = mobile
    ? "<h1>Pair this phone</h1><p>This browser will have access to the desktop dashboard, including administrative controls.</p>"
    : `<h1>Connect Gemini</h1>
    <form method="post" action="/pair"><label for="pin">Enter the six digits shown on your computer</label>
    <input id="pin" name="pin" type="text" aria-invalid="false" required inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6">
    <button type="submit">Continue</button></form>`
  res.type("html").send(`<!doctype html><html lang="en"><meta charset="utf-8">
    <meta name="viewport" content="width=device-width,initial-scale=1"><title>OpenChatX</title>
    <style nonce="${nonce}">
    body{font:16px/1.5 system-ui;background:#101316;color:#edf2f6;margin:6vh auto;padding:20px;max-width:35rem;overflow-wrap:anywhere}
    form{background:#1d2329;padding:20px;border-radius:16px;margin:1rem 0}
    button,input{box-sizing:border-box;font:inherit;padding:12px;border:0;border-radius:8px;width:100%;margin-top:12px}
    button{background:#9fe4ce;color:#13231f;font-weight:600;cursor:pointer}
    input{font-size:24px;letter-spacing:.3em}strong{color:#9fe4ce}
    </style><main><strong>OpenChatX</strong>${body}<p role="status" id="status"></p></main>
    <script nonce="${nonce}">
    const statusText = document.querySelector('#status')
    const form = document.querySelector('form')
    const fragment = location.hash.slice(1)
    history.replaceState(null, '', location.pathname + location.search)
    async function start(pin) {
      if(form) form.hidden = true
      try {
        const request = await fetch('/pair' + location.search, {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({pin})})
        if (!request.ok) throw Error()
        const {ticket, match} = await request.json()
        statusText.textContent = 'Check that ' + match + ' appears on your computer, then approve there.'
        for (;;) {
          await new Promise(resolve=>setTimeout(resolve,1500))
          const reply = await fetch('/finish',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({ticket})})
          if(reply.status===202) continue
          if(!reply.ok) throw Error()
          location.replace((await reply.json()).next)
          return
        }
      } catch {
        statusText.textContent = 'Pairing failed. Check the code or start again on your computer.'
        if(form) {form.hidden=false; form.reset(); form.querySelector('input').focus()}
      }
    }
    if(form) {
      const field=form.querySelector('input')
      const sync=()=>field.setAttribute('aria-invalid', String(field.matches(':user-invalid')))
      for(const event of ['input','blur','invalid'])field.addEventListener(event,sync)
      form.onsubmit = e=>{e.preventDefault();start(field.value)}
    }
    else if(fragment) start(fragment)
    else statusText.textContent = 'Scan a new code from OpenChatX.'
    </script></html>`)
}
