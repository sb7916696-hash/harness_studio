import time, sys
t0=time.perf_counter()
import torch
print("import torch: %.1fs threads=%d"%(time.perf_counter()-t0, torch.get_num_threads()), flush=True)
for name,dt in (("fp32",torch.float32),):
    n=1024
    a=torch.randn(n,n,dtype=dt); b=torch.randn(n,n,dtype=dt)
    a@b
    t=time.perf_counter(); k=5
    for _ in range(k): a@b
    d=time.perf_counter()-t
    print(name,"matmul %d: %.1f GFLOPS"%(n, 2*n**3*k/d/1e9), flush=True)
