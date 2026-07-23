# Meridian — VPS / 24 საათიანი სკანერი

ეს არის სრული პროექტი VPS-ზე გასაშვებად. GitHub-ზე ატვირთე ამ არქივის **გახსნილი შიგთავსი** (არა ZIP ფაილი).

## Namecheap VPS-ზე გაშვება

1. აირჩიე Ubuntu VPS მინიმუმ 2 GB RAM-ით; 4 GB სასურველია.
2. VPS-ზე დააყენე Docker და Docker Compose.
3. GitHub repository დააკლონირე VPS-ზე და შექმენი `.env` ფაილი `.env.example`-ის მიხედვით.
4. გაუშვი `docker build -t meridian .` და შემდეგ `docker run -d --restart unless-stopped --env-file .env -p 3000:3000 meridian`.
5. Nginx/SSL და დომენის DNS დააკავშირე პორტ 3000-ზე.

`--restart unless-stopped` უზრუნველყოფს worker-ის ავტომატურ გაშვებას VPS-ის რესტარტის შემდეგ. სკანერი ერთდროულად რჩება გაშვებული მაშინაც, როდესაც საიტს არცერთი მომხმარებელი არ ხსნის.

## GitHub Pages

GitHub Pages-ისთვის ცალკე სტატიკური ZIP გამოიყენე. ის 24/7 სკანირებას არ უზრუნველყოფს.
