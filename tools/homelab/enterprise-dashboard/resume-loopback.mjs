// Used only by the disposable Node Playwright worker. The pilot requires a
// fixed HTTPS origin. Forward opaque TLS only to the owned random port.
import {createServer} from 'node:http';
import {connect} from 'node:net';
import {once} from 'node:events';

export async function launchLoopback(chromium,{origin,port,spki}){
  if(origin!=='https://allura.home.arpa:8443'||!Number.isInteger(port)||port<1||port>65535||
     !/^[A-Za-z0-9+/]{43}=$/.test(spki)){throw new Error('invalid_loopback_fixture');}
  const proxy=createServer((_,response)=>response.writeHead(403).end());
  const sockets=new Set();
  function track(socket){
    sockets.add(socket);
    socket.on('error',()=>socket.destroy());
    socket.on('close',()=>sockets.delete(socket));
  }
  proxy.on('connection',track);
  proxy.on('connect',(request,client,head)=>{
    if(request.url!=='allura.home.arpa:8443'){client.destroy();return;}
    const local=connect(port,'127.0.0.1',()=>{
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if(head.length){local.write(head);}
      client.pipe(local).pipe(client);
    });
    track(local);
    client.on('close',()=>local.destroy());
    local.on('close',()=>client.destroy());
  });
  function stop(){
    for(const socket of sockets){socket.destroy();}
    proxy.close();
  }
  try{
    proxy.listen(0,'127.0.0.1');
    await once(proxy,'listening');
    const browser=await chromium.launch({headless:true,args:[
      '--proxy-server=http://127.0.0.1:'+proxy.address().port,
      '--proxy-bypass-list=<-loopback>',
      '--host-resolver-rules=MAP * ~NOTFOUND,EXCLUDE 127.0.0.1',
      '--ignore-certificate-errors-spki-list='+spki,
    ]});
    browser.once('disconnected',stop);
    return browser;
  }catch(error){stop();throw error;}
}
