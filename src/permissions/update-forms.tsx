import type { usePlugin } from "@opencode/plugin/tui"
import { TextAttributes } from "@opentui/core"

function planLine(line:string) {
  const removed=line.startsWith("[−]") && line.match(/^(.*?)~~(.*)~~( \| .*)$/)
  const color=line.includes("🟣")?"#c18bff":line.startsWith("[+]")?"#57ca83":line.startsWith("[−]")?"#ff6868":
    line.startsWith("[~]")?"#f5cb5c":line.startsWith("[=]")?"#939393":undefined
  if (!removed) return <text wrapMode="word" fg={color}>{line}</text>
  return <text wrapMode="word" fg={color}>{removed[1]}<span style={{fg:"#ff6868",attributes:TextAttributes.STRIKETHROUGH}}>{removed[2]}</span>{removed[3]}</text>
}

// OpenCode 2.6.7 may not refresh a running tab after a plugin creates a
// session form. The inbox notice is queued only after the form exists.
export function watchUpdateForms(context: ReturnType<typeof usePlugin>) {
  function offerInOpenChat() {
    const route = context.ui.router.current()
    if (route.type !== "session" || context.data.session.get(route.sessionID)?.parentID) return
    void context.client.session.command({
      sessionID:route.sessionID,name:"muagba-base/permissions-update",text:"offer",
    }).catch(()=>undefined) // The next prompt also checks for an update.
  }
  offerInOpenChat()
  const stopPluginUpdates = context.data.on("plugin.updated", offerInOpenChat)
  const stopConnectionUpdates = context.data.on("mcp.status.changed", offerInOpenChat)
  function plan() {
    const route = context.ui.router.current()
    if (route.type !== "session") return
    const value = context.data.session.form.list(route.sessionID)?.[0]?.metadata?.muagbaPermissionPlan
    if (typeof value === "string") return value
  }
  context.keymap.layer(()=>({
    mode:"global",
    commands:[{
      id:"muagba.permissions.plan",title:"MUAGBA: показать план обновления",
      bind:"f4",enabled:()=>!!plan(),
      run:()=>{
        const text = plan()
        if (!text) return
        context.ui.dialog.show(()=>(
          <box padding={1} gap={1}>
            <text>План обновления · ↑↓ прокрутка · Esc к решению</text>
            <scrollbox focused height={12}>
              {text.split("\n").map(planLine)}
            </scrollbox>
          </box>
        ))
        context.ui.dialog.set({size:"large",centered:true})
      },
    }],
  }))
  const stopInbox = context.data.on("session.inbox.enqueued", ({data:{item,sessionID}}) => {
    if (item.type !== "synthetic" ||
        !(item.payload.metadata?.muagbaPermissionUpdate || item.payload.metadata?.muagbaFormReady)) return
    const forms = context.data.session.form
    forms.invalidate(sessionID)
    void forms.sync(sessionID).catch(()=>context.ui.toast.show({
      message:"Не удалось загрузить форму MUAGBA. Откройте сессию заново.",variant:"error",
    }))
  })
  return () => { stopInbox(); stopPluginUpdates(); stopConnectionUpdates() }
}
