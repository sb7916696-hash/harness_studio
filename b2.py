import torch, time, json, torch.nn as nn
d,L,V,T,B=256,6,4096,128,8
class Blk(nn.Module):
    def __init__(s):
        super().__init__(); s.n1=nn.LayerNorm(d); s.att=nn.MultiheadAttention(d,4,batch_first=True); s.n2=nn.LayerNorm(d); s.ff=nn.Sequential(nn.Linear(d,4*d),nn.GELU(),nn.Linear(4*d,d))
    def forward(s,x):
        m=torch.triu(torch.ones(x.size(1),x.size(1),dtype=torch.bool),1)
        h=s.n1(x); x=x+s.att(h,h,h,attn_mask=m,need_weights=False)[0]; return x+s.ff(s.n2(x))
class M(nn.Module):
    def __init__(s):
        super().__init__(); s.e=nn.Embedding(V,d); s.b=nn.Sequential(*[Blk() for _ in range(L)]); s.o=nn.Linear(d,V,bias=False)
    def forward(s,x): return s.o(s.b(s.e(x)))
m=M(); params=sum(p.numel() for p in m.parameters()); opt=torch.optim.AdamW(m.parameters(),1e-3)
x=torch.randint(0,V,(B,T))
def step():
    opt.zero_grad(); l=nn.functional.cross_entropy(m(x).view(-1,V),x.view(-1)); l.backward(); opt.step()
t=time.perf_counter(); step(); print("first step %.2fs params=%d"%(time.perf_counter()-t,params), flush=True)
t=time.perf_counter(); n=5
for _ in range(n): step()
dt=time.perf_counter()-t
tok=B*T*n/dt
print(json.dumps({"toy_params":params,"seconds_per_step":round(dt/n,3),"train_tokens_per_sec":round(tok),"effective_gflops":round(6*params*tok/1e9,1)}), flush=True)
