
import { createClient } from '@supabase/supabase-js'
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Buscar .env en el directorio actual o uno arriba
let envPath = path.join(__dirname, '../.env');
if (!fs.existsSync(envPath)) {
    envPath = 'c:/xampp/htdocs/stickersya/.env';
}

console.log('Using env:', envPath);
const envContent = fs.readFileSync(envPath, 'utf8');
const lines = envContent.split('\n');
const env = {};
lines.forEach(line => {
    const parts = line.split('=');
    if (parts.length === 2) env[parts[0].trim()] = parts[1].trim();
});

const supabaseUrl = env.SUPABASE_URL || process.env.SUPABASE_URL;
const supabaseKey = env.SUPABASE_KEY || process.env.SUPABASE_KEY;

if (!supabaseUrl || !supabaseKey) {
    console.error('Missing Supabase credentials in', envPath);
    process.exit(1);
}

const supabase = createClient(supabaseUrl, supabaseKey);

async function setupAdmin() {
    const email = 'ochoa.luca@gmail.com';
    console.log(`Setting up admin: ${email}`);

    // 1. Check if user exists
    let { data: user, error } = await supabase
        .from('users')
        .select('*')
        .eq('email', email)
        .single();

    if (error && error.code !== 'PGRST116') {
        console.error('Error checking user:', error.message);
        return;
    }

    if (!user) {
        console.log('User not found by email, creating new admin...');
        const { data, error: insertError } = await supabase
            .from('users')
            .insert([{ 
                email, 
                role: 'admin', 
                nickname: 'Luca Admin',
                whatsapp_number: 'admin_luca' // Placeholder para evitar error de NOT NULL
            }])
            .select()
            .single();
        
        if (insertError) {
            console.error('Error creating admin:', insertError.message);
        } else {
            console.log('Admin user created successfully:', data.id);
        }
    } else {
        console.log('User found, updating role to admin...');
        const { data, error: updateError } = await supabase
            .from('users')
            .update({ role: 'admin' })
            .eq('email', email)
            .select();
        
        if (updateError) {
            console.error('Error updating role:', updateError.message);
        } else {
            console.log('Admin role granted successfully.');
        }
    }
}

setupAdmin();
