if('serviceWorker' in navigator&&/^https?:$/.test(location.protocol)){
  var hadSW=!!navigator.serviceWorker.controller;
  navigator.serviceWorker.addEventListener('message',function(e){if(e.data&&e.data.type==='UPDATED'&&window.__kuroUpdate)window.__kuroUpdate()});
  navigator.serviceWorker.register('sw.js').then(function(reg){
    reg.addEventListener('updatefound',function(){var nw=reg.installing;if(nw)nw.addEventListener('statechange',function(){if(nw.state==='installed'&&hadSW&&window.__kuroUpdate)window.__kuroUpdate()})});
  }).catch(function(){});
}
