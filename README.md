# Raaz Gullak

Dost gumnaam note daalte hain, gullak time aane par phootti hai. Login nahi chahiye.

## Render par live karo

1. Is folder ki saari files ek naye GitHub repo mein daalo (`node_modules` nahi).
2. Render: **New > Blueprint**, woh repo chuno.
3. Deploy karo. UPI ID, naam aur ₹5 `render.yaml` mein hain.

## Payment check

Site sirf dekhti hai ki transaction number 12 digit ka hai aur pehle use nahi hua. Bank se check nahi hota, isliye galat number se bhi gullak khul sakti hai. Render ke Logs mein `PAYMENT utr=...` lines ko apni UPI history se milao.

Agar Render free database na banane de (free plan mein ek hi milta hai), toh neon.tech par free Postgres banao. Render mein **New > Web Service** se repo jodo, build `npm install`, start `npm start`, aur `DATABASE_URL`, `UPI_ID`, `UPI_NAME` khud daalo.

`DATABASE_URL` ke bina notes server restart par mit jaate hain.

## Apne computer par

    npm install
    UPI_ID=naam@bank UPI_NAME="Tumhara Naam" npm start

http://localhost:3000 kholo. UPI ID nahi doge toh gullak bina payment ke khulegi.
