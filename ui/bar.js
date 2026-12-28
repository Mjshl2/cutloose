const $ = i => document.getElementById(i);
cl.on('bar', d => { $('pause').className = d.paused ? 'alt' : ''; $('sound').className = (d.snd ? '' : 'alt') + (d.audio ? '' : ' none'); });
cl.on('mouse', p => document.querySelectorAll('button').forEach(b => b.classList.toggle('hot', b.id === p.on)));
document.querySelectorAll('button').forEach(b => b.onclick = () => cl.tell('button', b.id)); addEventListener('contextmenu', e => { e.preventDefault(); cl.tell('menu'); });
