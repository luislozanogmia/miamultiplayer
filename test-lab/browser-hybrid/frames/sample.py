# Read visible RGB on the two X11 roots. Only the controlled test displays are sampled.
import ctypes as c,time,json,sys,signal
x=c.CDLL('libX11.so.6')
ptr=c.c_void_p
def fn(name,restype,*args):
 f=getattr(x,name);f.argtypes=args;f.restype=restype
 return f
op=fn('XOpenDisplay',ptr,c.c_char_p)
root=fn('XDefaultRootWindow',c.c_ulong,ptr)
read=fn('XGetImage',ptr,ptr,c.c_ulong,c.c_int,c.c_int,c.c_uint,c.c_uint,c.c_ulong,c.c_int)
pixel=fn('XGetPixel',c.c_ulong,ptr,c.c_int,c.c_int)
release=fn('XDestroyImage',c.c_int,ptr)
class Image(c.Structure):
 _fields_=[('width',c.c_int),('height',c.c_int),('offset',c.c_int),('format',c.c_int),('data',ptr)]
kind,mode=sys.argv[1:3]
ox,oy=map(int,sys.argv[3:])
devices=[]
for name,offset in ([(':196',oy)] if mode=='native' else [(':198',0),(':196',oy)]):
 d=op(name.encode());devices.append((d,root(d),offset,[]))
a,b={'typing':(20,42),'page':(900,195),'list':(300,195),'animation':(115,195)}[kind]
w=1250 if kind=='typing' else 1
go=True
def stop(*args):
 global go
 go=False
signal.signal(signal.SIGTERM,stop)
print('ready',flush=True)
until=time.time()+18
while go and time.time()<until:
 for d,r,offset,frames in devices:
  im=read(d,r,a+(ox if offset else 0),b+offset,w,1,0xffffffff,2)
  now=time.time_ns()/1e6
  if w==1:
   v=pixel(im,0,0)
   value=v>>16 if v&65535==157*256+53 else -1
  else:
   line=c.string_at(Image.from_address(im).data,w*4)[::4]
   idx=line.rstrip(b'\xff')
   value=(len(idx)+19)//20
  release(im)
  if not frames or frames[-1][0]!=value:frames.append([value,now])
 time.sleep(.0016)
print(json.dumps([d[-1] for d in devices]),flush=True)
