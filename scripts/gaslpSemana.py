#!/usr/bin/env python3
"""Extrae una semana del PDF de precios maximos de Gas LP de la CNE y la liga
al catalogo de municipios del INEGI.
Uso: python3 scripts/gaslpSemana.py <pdf> <semana_inicio> <semana_fin> <csv_salida>
No corre en Render: necesita pdfplumber + geopandas y los poligonos del INEGI.
Se ejecuta a mano cuando la CNE publica la semana.
"""
import sys, re, unicodedata, difflib
import pdfplumber, geopandas as gpd, pandas as pd

PDF, SEM_INI, SEM_FIN, SALIDA = sys.argv[1:5]
# Capas del INEGI (00mun.shp y 00ent.shp). Se guardan sueltas, NO el zip de
# 2.8 GB del que salieron: son 75 MB y es lo unico que el proceso necesita.
# Se puede forzar la ruta con la variable GASLP_INEGI.
import os, glob
def _capas():
    cands = [os.environ.get("GASLP_INEGI"),
             "/Users/javierdiaz/gasgas-repos/inegi-capas"]
    cands += glob.glob("/sessions/*/mnt/gasgas-repos/inegi-capas")
    cands += glob.glob("/sessions/*/inegi/conjunto_de_datos")
    for c in cands:
        if c and os.path.exists(os.path.join(c, "00mun.shp")):
            return c
    raise SystemExit(
        "No encuentro 00mun.shp. Esperaba la carpeta inegi-capas en gasgas-repos.\n"
        "Si se borro, se vuelve a bajar el paquete del INEGI y se extraen\n"
        "conjunto_de_datos/00mun.* y 00ent.*, o se apunta con GASLP_INEGI=<ruta>.")
INEGI = _capas()
print(f"capas INEGI     : {INEGI}")

def base(s):
    s = str(s or "").strip().lower()
    return " ".join("".join(c for c in unicodedata.normalize("NFD", s)
                            if unicodedata.category(c) != "Mn").split())

def norm_ent(s):
    s = base(s)
    for a, b in [(" de zaragoza", ""), (" de ignacio de la llave", ""), (" de ocampo", ""),
                 ("estado de mexico", "mexico"), ("ciudad de mexico", "distrito federal")]:
        s = s.replace(a, b)
    return s

ALIAS = {("08","rosario"):"08056", ("12","apaxtla"):"12006",
         ("20","juchitan de zaragoza"):"20043", ("20","villa hidalgo"):"20038",
         ("20","san blas atempa"):"20124", ("23","solidaridad"):"23008",
         ("20","miahuatlan de porfirio diaz"):"20059"}

filas = []
with pdfplumber.open(PDF) as pdf:
    for pag in pdf.pages:
        renglones = {}
        for w in pag.extract_words(x_tolerance=1.5, y_tolerance=2):
            renglones.setdefault(round(w["top"] / 3), []).append(w)
        for k in sorted(renglones):
            ws = sorted(renglones[k], key=lambda w: w["x0"])
            if not re.match(r"^\d+\s", " ".join(w["text"] for w in ws)):
                continue
            precios = [w for w in ws if w["text"].startswith("$")]
            if len(precios) < 2:
                continue
            kg, lt = precios[-2]["text"], precios[-1]["text"]
            medio = [w for w in ws[1:] if w["x0"] < precios[-2]["x0"] - 1]
            if len(medio) < 2:
                continue
            huecos = [(medio[i+1]["x0"] - medio[i]["x1"], i) for i in range(len(medio)-1)]
            _, corte = max(huecos)
            filas.append({"region": int(ws[0]["text"]),
                          "estado": " ".join(w["text"] for w in medio[:corte+1]),
                          "municipio": " ".join(w["text"] for w in medio[corte+1:]),
                          "precio_kg": float(kg.replace("$","").replace(",","")),
                          "precio_litro": float(lt.replace("$","").replace(",",""))})

for r in filas:
    if r["estado"].startswith("Veracruz de Ignacio de la") and r["municipio"].startswith("Llave "):
        r["estado"], r["municipio"] = "Veracruz de Ignacio de la Llave", r["municipio"][6:]

print(f"filas extraidas  : {len(filas)}")
print(f"regiones         : {len({f['region'] for f in filas})}")
print(f"estados          : {len({f['estado'] for f in filas})}")
if filas:
    pl = [f['precio_litro'] for f in filas]
    print(f"precio litro     : ${min(pl)} a ${max(pl)}")

ent = gpd.read_file(f"{INEGI}/00ent.shp")[["CVE_ENT","NOMGEO"]]
mapa_ent = dict(zip(ent.NOMGEO.map(norm_ent), ent.CVE_ENT))
mun = gpd.read_file(f"{INEGI}/00mun.shp")[["CVEGEO","CVE_ENT","NOMGEO"]]
por_cvegeo = dict(zip(mun.CVEGEO, mun.NOMGEO))
cat = {}
for _, r in mun.iterrows():
    cat.setdefault(r.CVE_ENT, {}).setdefault(base(r.NOMGEO), []).append((r.CVEGEO, r.NOMGEO))
homonimos = {(e, n): v for e, d in cat.items() for n, v in d.items() if len(v) > 1}
print(f"nombres repetidos en el INEGI: {len(homonimos)}")
usados = set()

sal, aprox, fallo = [], [], []
for r in filas:
    ce = mapa_ent.get(norm_ent(r["estado"]))
    if not ce:
        fallo.append(r); continue
    k, c = base(r["municipio"]), cat[ce]
    if (ce, k) in ALIAS:
        cv = ALIAS[(ce, k)]; nom = por_cvegeo[cv]
    else:
        if k not in c:
            m = difflib.get_close_matches(k, list(c), n=1, cutoff=0.85)
            if not m:
                fallo.append(r); continue
            k = m[0]; aprox.append((r["municipio"], c[k][0][1]))
        # homonimos: tomar la primera clave aun sin usar
        libres = [x for x in c[k] if x[0] not in usados]
        cv, nom = (libres or c[k])[0]
        usados.add(cv)
    sal.append({"cvegeo": cv, "estado": r["estado"], "municipio_cne": r["municipio"],
                "municipio_inegi": nom, "region": r["region"],
                "precio_kg": r["precio_kg"], "precio_litro": r["precio_litro"],
                "semana_inicio": SEM_INI, "semana_fin": SEM_FIN})

print(f"ligados          : {len(sal)} de {len(filas)} ({len(sal)/max(len(filas),1)*100:.2f}%)")
print(f"aproximados      : {len(aprox)} -> {aprox}")
print(f"sin ligar        : {len(fallo)} -> {[(f['estado'], f['municipio']) for f in fallo]}")

vistos, dup = {}, []
for s in sal:
    if s["cvegeo"] in vistos:
        dup.append((s["cvegeo"], vistos[s["cvegeo"]], s))
    else:
        vistos[s["cvegeo"]] = s
if dup:
    print("\nCVEGEO repetidos:")
    for cv, a, b in dup:
        et = "MISMO PRECIO" if a["precio_litro"] == b["precio_litro"] else "PRECIO DISTINTO"
        print(f"  {cv} {a['municipio_inegi']}: ${a['precio_litro']} vs ${b['precio_litro']}  [{et}]")
print(f"unicos           : {len(vistos)}")

pd.DataFrame(list(vistos.values())).to_csv(SALIDA, index=False)
print(f"\nescrito: {SALIDA}")
