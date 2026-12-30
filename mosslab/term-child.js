'use strict';
// Only the workbench that created this exact frame can hand it a binding.
// No postMessage listener, URL fragment or persistent copy of the launch key.
if(parent!==window && location.pathname==='/mossterm-space.html'){
  const ticket=parent.mossTerm?.takeSpace(window);
  if(ticket){
    window.mossTerminalKey=ticket.key;
    window.mossSpace=ticket.space;
  }
}
