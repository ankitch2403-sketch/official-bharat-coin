const menuToggle=document.getElementById('menuToggle');
const mainNav=document.getElementById('mainNav');
if(menuToggle&&mainNav){
  menuToggle.addEventListener('click',()=>{
    const open=mainNav.classList.toggle('open');
    menuToggle.setAttribute('aria-expanded',String(open));
  });
  mainNav.querySelectorAll('a').forEach(a=>a.addEventListener('click',()=>{
    mainNav.classList.remove('open');
    menuToggle.setAttribute('aria-expanded','false');
  }));
}
const year=document.getElementById('year');
if(year) year.textContent=new Date().getFullYear();
const copyButton=document.getElementById('copyContract');
const address=document.getElementById('contractAddress');
const toast=document.getElementById('toast');
function showToast(message){
  if(!toast)return;
  toast.textContent=message;
  toast.classList.add('show');
  window.setTimeout(()=>toast.classList.remove('show'),2200);
}
if(copyButton&&address){
  copyButton.addEventListener('click',async()=>{
    try{
      await navigator.clipboard.writeText(address.textContent.trim());
      showToast('Contract address copied');
    }catch(e){
      const range=document.createRange();
      range.selectNodeContents(address);
      const selection=window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      showToast('Address selected — copy it manually');
    }
  });
}
