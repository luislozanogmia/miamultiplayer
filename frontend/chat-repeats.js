/* The same message from a bot, several times in a row, is shown once. A bot
   that keeps failing the same way (an automation retrying every few minutes)
   would otherwise fill the chat with copies. The newest copy is kept, with a
   line under it saying how many times it was said and since when. */
(function(root, factory){
  var api = factory();
  if(typeof module === 'object' && module.exports) module.exports = api;
  else root.MiaChatRepeats = api;
})(typeof window !== 'undefined' ? window : globalThis, function(){
  'use strict';

  function sameWords(text){
    return String(text || '').replace(/\s+/g, ' ').trim();
  }

  // opts.canFold(message) says whether a message may fold at all: a bot's
  // plain text, with no file, thread or card of its own.
  function groupRepeats(messages, opts){
    var canFold = opts && opts.canFold || function(){ return true; };
    var out = [];
    var run = null;
    (messages || []).forEach(function(message){
      var words = message && canFold(message) ? sameWords(message.body) : '';
      if(run && words && run.words === words && run.sender === message.sender){
        run.count += 1;
        out[out.length - 1] = Object.assign({}, message, {repeats: run.count, repeatsSince: run.since});
        return;
      }
      run = words ? {words: words, sender: message.sender, count: 1, since: message.ts} : null;
      out.push(message);
    });
    return out;
  }

  function noteText(message, dateText){
    if(!message || !(message.repeats > 1)) return '';
    return 'Said ' + message.repeats + ' times' + (dateText ? ' since ' + dateText : '');
  }

  return {groupRepeats: groupRepeats, noteText: noteText};
});
