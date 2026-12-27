"""Conservative subset of complete ordered OpenCode message histories."""
def match(rows,mid,dispatch):
    if not rows or rows[-1]["type"]!="idle" or rows[-1].get("outcome")!="succeeded":
        return None
    inputs=[]; results=[]; ambiguous=False
    for row in rows:
        ty=row["type"]
        if ty=="user":
            inputs.append(row)
        elif ty=="assistant":
            content=row.get("content",[])
            if row.get("finish")=="tool-calls":
                tools=[p for p in content if p["type"]=="tool"]
                if not tools or any(t["state"]["status"]!="completed" for t in tools):
                    ambiguous=True
                continue
            if row.get("finish")!="stop":
                ambiguous=True
                continue
            if len(inputs)==1 and not ambiguous and inputs[0]["id"]==mid and inputs[0].get("metadata",{}).get("dispatch")==dispatch:
                body="".join(p["text"] for p in content if p["type"]=="text").strip()
                if body:results.append(body)
            inputs=[];ambiguous=False
        elif ty=="idle":
            if inputs and any(x["id"]==mid for x in inputs):return None
            inputs=[];ambiguous=False
        else:
            ambiguous=True
    return results[0] if len(results)==1 and sum(r["id"]==mid for r in rows)==1 else None
