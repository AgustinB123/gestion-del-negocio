import zipfile, re, sys, xml.etree.ElementTree as ET
NS={'m':'http://schemas.openxmlformats.org/spreadsheetml/2006/main','r':'http://schemas.openxmlformats.org/officeDocument/2006/relationships'}
def col(ref):
    n=0
    for ch in re.match(r'[A-Z]+',ref).group(): n=n*26+ord(ch)-64
    return n-1
def read(path):
    z=zipfile.ZipFile(path)
    ss=[]
    if 'xl/sharedStrings.xml' in z.namelist():
        for si in ET.fromstring(z.read('xl/sharedStrings.xml')).findall('m:si',NS):
            ss.append(''.join(t.text or '' for t in si.iter('{%s}t'%NS['m'])))
    wb=ET.fromstring(z.read('xl/workbook.xml'))
    rels={r.get('Id'):r.get('Target') for r in ET.fromstring(z.read('xl/_rels/workbook.xml.rels'))}
    # styles: which numFmt ids are dates
    styles=ET.fromstring(z.read('xl/styles.xml'))
    custom={int(n.get('numFmtId')):n.get('formatCode') for n in styles.iterfind('.//m:numFmts/m:numFmt',NS)}
    xfs=[int(x.get('numFmtId')) for x in styles.find('m:cellXfs',NS)]
    def isdate(s):
        i=xfs[s] if s<len(xfs) else 0
        if 14<=i<=22 or 45<=i<=47: return True
        f=custom.get(i,'')
        return bool(re.search(r'[dmy]',re.sub(r'"[^"]*"|\[[^\]]*\]','',f),re.I)) and i>=164
    out={}
    for sh in wb.find('m:sheets',NS):
        t=rels[sh.get('{%s}id'%NS['r'])]; t=t.lstrip('/'); t=t if t.startswith('xl/') else 'xl/'+t
        rows=[]
        for row in ET.fromstring(z.read(t)).iterfind('.//m:sheetData/m:row',NS):
            cells={}
            for c in row.findall('m:c',NS):
                v=c.find('m:v',NS); ty=c.get('t'); val=None
                if ty=='s' and v is not None: val=ss[int(v.text)]
                elif ty=='inlineStr': val=''.join(x.text or '' for x in c.iter('{%s}t'%NS['m']))
                elif ty in('str','e') and v is not None: val=v.text
                elif ty=='b' and v is not None: val=bool(int(v.text))
                elif v is not None:
                    val=float(v.text)
                    if isdate(int(c.get('s') or 0)):
                        import datetime; val=(datetime.date(1899,12,30)+datetime.timedelta(days=int(val))).isoformat()
                    elif val==int(val): val=int(val)
                f=c.find('m:f',NS)
                cells[col(c.get('r'))]=(val, f.text if f is not None else None)
            rows.append((int(row.get('r')),cells))
        out[sh.get('name')]=rows
    return out
